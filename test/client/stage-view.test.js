import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  normalizeStageStatus,
  resolvePaneStatus,
  sortBackgroundEntries,
  createWingCard,
  createGroupWingCard,
  renderCockpitView,
  renderDeckView,
  renderRibbonView,
  renderWorkplaneView,
  refreshWingContainer,
  refreshDeckBackCards,
  createRatioBubble,
  captureFlipRects,
  captureOutgoingStageGhost,
  computeNativeStageTransition,
  flushActiveFlipAnimations,
  focusRibbonPane,
  focusWorkplanePane,
  playFlip,
  STAGE_MODE_ICONS,
} from '../../plugins/workbench/client/stage-view.js';
import {
  computeStageLayoutRects,
  upsertStageGroup,
  pruneStageGroups,
  removePaneFromStageGroups,
  serializeStageGroups,
  deserializeStageGroups,
} from '../../plugins/workbench/client/stage-group.js';
import { buildPaneGroupCardModel, createStableOrderController } from '../../plugins/workbench/client/stage-card-model.js';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';
import { createWorkbench } from '../../plugins/workbench/client/index.js';
import { createViewStore } from '../../plugins/workbench/client/model.js';
import { readNativeTerminalGeometry } from '../../plugins/workbench/client/terminal/native-bridge.js';
import { readContainerClientSize } from '../../plugins/workbench/client/terminal/reveal-fit.js';

const LAYOUT_PICKER_SRC = readFileSync(new URL('../../plugins/layouts/client/js/layout-picker.js', import.meta.url), 'utf8');
const target = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c-stage' };

function createSessionFixture({ width = 1000, height = 680 } = {}) {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test', runScripts: 'outside-only' });
  const win = dom.window;
  const sockets = [];
  const resizeObservers = [];
  class Terminal {
    constructor(options) {
      this.options = options;
      this.cols = 80;
      this.rows = 24;
      this.writes = [];
      this.scrollListeners = new Set();
      this.writeParsedListeners = new Set();
      this.listeners = { scroll: () => {}, writeParsed: () => {} };
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      this._core = {
        coreService: { triggerDataEvent: (data) => this.listeners.data?.(data) },
        _renderService: { dimensions: { css: { cell: { width: 8, height: 18 } } } },
      };
      this.buffer = { active: { viewportY: 0, baseY: 0, type: 'normal', getLine: () => null } };
      this.modes = { mouseTrackingMode: 'none' };
    }
    open(host) {
      this.element = win.document.createElement('div');
      this.element.className = 'xterm';
      const screen = win.document.createElement('div');
      screen.className = 'xterm-screen';
      screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 360 });
      this.element.append(screen);
      this.textarea = win.document.createElement('textarea');
      this.textarea.className = 'xterm-helper-textarea';
      this.element.append(this.textarea);
      host.append(this.element);
    }
    loadAddon() {}
    attachCustomWheelEventHandler() {}
    onData(fn) { this.listeners.data = fn; return { dispose() {} }; }
    onBinary(fn) { this.listeners.binary = fn; return { dispose() {} }; }
    onTitleChange(fn) { this.listeners.title = fn; return { dispose() {} }; }
    onWriteParsed(fn) { this.writeParsedListeners.add(fn); return { dispose: () => this.writeParsedListeners.delete(fn) }; }
    onScroll(fn) { this.scrollListeners.add(fn); return { dispose: () => this.scrollListeners.delete(fn) }; }
    clearSelection() {}
    write(data, done) { this.writes.push(data); done?.(); }
    reset() {}
    resize(cols, rows) { this.cols = cols; this.rows = rows; }
    focus() { this.textarea?.focus(); }
    dispose() { this.element?.remove(); }
    refresh() {}
    clearTextureAtlas() {}
    getSelection() { return ''; }
  }
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  win.Terminal = Terminal;
  win.WebSocket = Socket;
  win.FitAddon = { FitAddon: class { fit() {} } };
  win.ResizeObserver = class {
    constructor(fn) { this.callback = fn; resizeObservers.push(this); }
    observe() {}
    disconnect() {}
  };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };
  win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
  win.Auth = { wsTokenParam: () => 'token=secret' };
  win.Api = { nodeUrl: (server, path) => '/n/' + server + path, workspaceUrl: (server, path) => '/n/' + server + path };
  win.MobileUI = { isMobile: () => false };
  const host = win.document.getElementById('host');
  let curWidth = width;
  let curHeight = height;
  Object.defineProperties(host, {
    clientWidth: { configurable: true, get: () => curWidth },
    clientHeight: { configurable: true, get: () => curHeight },
  });
  return {
    dom,
    win,
    host,
    sockets,
    resizeObservers,
    setWidth(w) { curWidth = w; },
    close: () => dom.window.close(),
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

function encodeSnapshotBinary({ paneId, seq, cols, rows, text }) {
  const payload = new TextEncoder().encode(text);
  const buf = new ArrayBuffer(21 + payload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 0x02);
  view.setUint32(1, Number(String(paneId).replace('%', '')), false);
  view.setUint32(5, seq, false);
  view.setUint16(9, cols, false);
  view.setUint16(11, rows, false);
  view.setUint32(13, 0, false);
  view.setUint32(17, 0, false);
  new Uint8Array(buf, 21).set(payload);
  return buf;
}

function encodeOutputBinary({ paneId, seq, text }) {
  const payload = new TextEncoder().encode(text);
  const buf = new ArrayBuffer(9 + payload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 0x01);
  view.setUint32(1, Number(String(paneId).replace('%', '')), false);
  view.setUint32(5, seq, false);
  new Uint8Array(buf, 9).set(payload);
  return buf;
}

function hydrateThreePanes(socket, { zoomed = false, activePaneId = '%1', soloClient = true, stageLayout = false } = {}) {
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
    zoomed,
    sizeLease: 'owner',
    inputAllowed: true,
    foreignClient: false,
    soloClient,
    stageLayout,
  }) });
  emitLayout(socket, { zoomed, activePaneId });
  socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 40, rows: 36, text: 'claude' }) });
  socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 40, rows: 36, text: 'codex' }) });
  socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%3', seq: 0, cols: 38, rows: 36, text: 'npm' }) });
}

function emitLayout(socket, { zoomed = false, activePaneId = '%1', paneCount = 3, newPaneKind = 'terminal', layoutString = 'mock' } = {}) {
  const panes = [
    { id: '%1', index: 0, width: 40, height: 36, cwd: '/app', command: 'claude' },
    { id: '%2', index: 1, width: 40, height: 36, cwd: '/app', command: 'codex' },
    { id: '%3', index: 2, width: 38, height: 36, cwd: '/app', command: 'npm' },
    { id: '%4', index: 3, width: 20, height: 36, cwd: '/app', command: 'zsh', kind: newPaneKind },
    { id: '%5', index: 4, width: 20, height: 36, cwd: '/app', command: 'zsh' },
    { id: '%6', index: 5, width: 20, height: 36, cwd: '/app', command: 'zsh' },
  ].slice(0, paneCount).map((pane) => ({ ...pane, active: pane.id === activePaneId }));
  socket.onmessage({ data: JSON.stringify({
    type: 'layout',
    windowId: '@1',
    windowCols: 120,
    windowRows: 36,
    zoomed,
    activePaneId,
    layoutString,
    tree: {
      type: 'split',
      dir: 'row',
      width: 120,
      height: 36,
      children: panes.map(({ id, width, height }) => ({ type: 'pane', paneId: id, width, height })),
    },
    panes,
  }) });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stage-view helpers and renderers', () => {
  it('prioritizes background entries by status (needs_you > failed > working > done > idle)', () => {
    const entries = [
      { paneId: '%1', meta: { index: 0 }, status: 'idle' },
      { paneId: '%2', meta: { index: 1 }, status: 'done' },
      { paneId: '%3', meta: { index: 2 }, status: 'working' },
      { paneId: '%4', meta: { index: 3 }, status: 'failed' },
      { paneId: '%5', meta: { index: 4 }, status: 'needs_you' },
      { paneId: '%6', meta: { index: 5 }, status: 'idle' },
    ];
    const sorted = sortBackgroundEntries(entries, (e) => e.status);
    expect(sorted.map((e) => e.paneId)).toEqual(['%5', '%4', '%3', '%2', '%1', '%6']);
  });

  it('renders cockpit right, left, both, and edge variants while keeping active pane Z=0 flat', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const activeEntry = makeMockEntry(doc, '%1', 0, 'claude');
    const bgEntries = [makeMockEntry(doc, '%2', 1, 'codex'), makeMockEntry(doc, '%3', 2, 'git')];
    const getStatus = (e) => (e.paneId === '%2' ? 'needs_you' : 'idle');
    const onSelect = vi.fn();

    renderCockpitView({ doc, host, activeEntry, bgEntries, cockpitLayout: 'right', edgeOpen: false, onSelect, getStatus });
    expect(host.querySelector('.seam-cockpit-layout:not(.wing-left)')).not.toBeNull();
    expect(host.querySelector('.seam-cockpit-stage')?.contains(activeEntry.el)).toBe(true);
    expect(activeEntry.el.style.transform || '').toBe('');
    expect(host.querySelectorAll('.seam-wing-card')).toHaveLength(2);

    renderCockpitView({ doc, host, activeEntry, bgEntries, cockpitLayout: 'left', edgeOpen: false, onSelect, getStatus });
    expect(host.querySelector('.seam-cockpit-layout.wing-left')).not.toBeNull();

    renderCockpitView({ doc, host, activeEntry, bgEntries, cockpitLayout: 'both', edgeOpen: false, onSelect, getStatus });
    expect(host.querySelectorAll('.seam-cockpit-wing.is-compact')).toHaveLength(2);
    expect(host.querySelector('.seam-cockpit-wing.wing-side-left')).not.toBeNull();

    renderCockpitView({ doc, host, activeEntry, bgEntries, cockpitLayout: 'edge', edgeOpen: false, onSelect, getStatus });
    expect(host.querySelector('.seam-edge-strip')).not.toBeNull();
    expect(host.querySelectorAll('.seam-edge-seg')).toHaveLength(2);
    expect(host.querySelector('.seam-edge-drawer')).not.toBeNull();
    host.querySelector('.seam-edge-seg[data-pane-id="%2"]').click();
    expect(onSelect).toHaveBeenCalledWith('%2');
    dom.window.close();
  });

  it('renders deck cascading cards with active pane in .seam-deck-front', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const activeEntry = makeMockEntry(doc, '%1', 0, 'main');
    const bgEntries = [makeMockEntry(doc, '%2', 1, 'back1'), makeMockEntry(doc, '%3', 2, 'back2')];
    const onSelect = vi.fn();

    renderDeckView({ doc, host, activeEntry, bgEntries, viewportWidth: 900, getStatus: () => 'working', onSelect });
    expect(host.querySelector('.seam-deck-stage')).not.toBeNull();
    expect(host.querySelectorAll('.seam-deck-back')).toHaveLength(2);
    expect(host.querySelector('.seam-deck-front')?.contains(activeEntry.el)).toBe(true);
    host.querySelector('.seam-deck-back[data-pane-id="%3"]').click();
    expect(onSelect).toHaveBeenCalledWith('%3');
    dom.window.close();
  });

  it('renders ribbon columns with configured width and minimap focus controls', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const entries = [makeMockEntry(doc, '%1', 0, 'one'), makeMockEntry(doc, '%2', 1, 'two')];
    const onSelect = vi.fn();

    renderRibbonView({ doc, host, entries, activePaneId: '%1', ribbonWidthPct: 82, nativeMode: false, getStatus: () => 'idle', onSelect });
    const cols = host.querySelectorAll('.seam-ribbon-col');
    expect(cols).toHaveLength(2);
    expect(cols[0].style.width).toBe('82%');
    const miniItems = host.querySelectorAll('.seam-ribbon-mini-item');
    expect(miniItems).toHaveLength(2);
    expect(miniItems[0].classList.contains('is-active')).toBe(true);
    miniItems[1].click();
    expect(onSelect).toHaveBeenCalledWith('%2');
    dom.window.close();
  });

  it('renders workplane viewport with sheets and focus action invoking onZoomPane', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const entries = [makeMockEntry(doc, '%1', 0, 'one'), makeMockEntry(doc, '%2', 1, 'two')];
    const onZoomPane = vi.fn();
    const workplaneState = { panX: 10, panY: 20, zoom: 1, positions: new Map() };

    renderWorkplaneView({
      doc,
      host,
      entries,
      activePaneId: '%1',
      workplaneState,
      getStatus: () => 'idle',
      onZoomPane,
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
    });
    expect(host.querySelector('.seam-workplane-viewport')).not.toBeNull();
    expect(host.querySelectorAll('.seam-wp-sheet')).toHaveLength(2);
    host.querySelector('.seam-wp-sheet[data-pane-id="%2"] .seam-wp-focus').click();
    expect(onZoomPane).toHaveBeenCalledWith('%2');
    dom.window.close();
  });

  it('formats NN% | NN% on createRatioBubble and removes node cleanly', () => {
    const dom = new JSDOM('<div></div>');
    const doc = dom.window.document;
    const bubble = createRatioBubble(doc);
    bubble.update(100, 200, 0.62);
    const el = doc.querySelector('.seam-ratio-bubble');
    expect(el).not.toBeNull();
    expect(el.textContent).toBe('62% | 38%');
    bubble.remove();
    expect(doc.querySelector('.seam-ratio-bubble')).toBeNull();
    dom.window.close();
  });
});

describe('Stage View new pane', () => {
  it('places the cockpit add slot on the configured wing and groups it with pane cards', () => {
    const f = createSessionFixture();
    const doc = f.win.document;
    const add = vi.fn();
    renderCockpitView({
      doc, host: f.host, activeEntry: makeMockEntry(doc, '%1', 0, 'main'),
      bgEntries: [makeMockEntry(doc, '%2', 1, 'two'), makeMockEntry(doc, '%3', 2, 'three')],
      cockpitLayout: 'right', onAddPane: add,
    });
    const slot = '.seam-wing-add-slot[data-stage-action="add-pane"]';
    expect(f.host.querySelector('.seam-cockpit-wing').lastElementChild.matches(slot)).toBe(true);
    refreshWingContainer(f.host, { cockpitLayout: 'left' });
    expect(f.host.querySelector('.wing-left .seam-cockpit-wing').lastElementChild.matches(slot)).toBe(true);
    refreshWingContainer(f.host, {
      cockpitLayout: 'both', teamWorkers: [{ id: 'worker', name: 'worker', parent_pane_id: '%1', state: 'running' }],
    });
    expect(f.host.querySelector('.wing-side-left ' + slot)).toBeNull();
    const button = f.host.querySelector('.seam-cockpit-wing:not(.wing-side-left) .is-pane-group').lastElementChild;
    expect(button.matches(slot)).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('新建窗格');
    expect(button.title).toBe('新建窗格');
    expect(button.textContent).toBe('');
    button.click();
    expect(add).toHaveBeenCalledWith({ mode: 'standalone' });
    button.focus();
    refreshWingContainer(f.host);
    expect(doc.activeElement.matches(slot)).toBe(true);

    refreshWingContainer(f.host, { bgEntries: [] });
    expect(f.host.querySelector('.is-team-group').nextElementSibling.matches(slot)).toBe(true);
    f.close();
  });

  it('keeps an add control in empty cockpit wings and drawers, and removes it when disabled', () => {
    const f = createSessionFixture();
    const doc = f.win.document;
    const add = vi.fn();
    renderCockpitView({
      doc, host: f.host, activeEntry: makeMockEntry(doc, '%1', 0, 'main'),
      bgEntries: [], cockpitLayout: 'left', onAddPane: add,
    });
    expect(f.host.querySelector('.seam-cockpit-wing')).toBeNull();
    expect(f.host.querySelector('.seam-cockpit-layout.wing-left').lastElementChild.className).toBe('seam-wing-add-rail');
    f.host.querySelector('.seam-wing-add-rail').click();

    refreshWingContainer(f.host, { cockpitLayout: 'edge', edgeOpen: true });
    expect(f.host.querySelector('.seam-wing-add-rail')).toBeNull();
    expect(f.host.querySelector('.seam-edge-seg')).toBeNull();
    expect(f.host.querySelector('.seam-edge-strip').lastElementChild.className).toBe('seam-edge-add');
    expect(f.host.querySelector('.seam-edge-drawer').lastElementChild.className).toBe('seam-wing-add-slot');
    f.host.querySelector('.seam-edge-add').click();
    f.host.querySelector('.seam-edge-drawer .seam-wing-add-slot').click();
    expect(add.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ mode: 'standalone' }]));

    refreshWingContainer(f.host, { onAddPane: null });
    expect(f.host.querySelector('[data-stage-action="add-pane"], .seam-edge-strip')).toBeNull();
    f.close();
  });

  it('offsets deck cards for one add cap across refreshes and restores their positions without it', () => {
    const f = createSessionFixture();
    const doc = f.win.document;
    const add = vi.fn();
    renderDeckView({
      doc, host: f.host, activeEntry: makeMockEntry(doc, '%1', 0, 'main'),
      bgEntries: [makeMockEntry(doc, '%2', 1, 'two'), makeMockEntry(doc, '%3', 2, 'three')], viewportWidth: 900,
    });
    const cardTops = () => [...f.host.querySelectorAll('.seam-deck-back, .seam-deck-front')].map((card) => card.style.top);
    expect(cardTops()).toEqual(['0px', '38px', '76px']);
    refreshDeckBackCards(f.host, { onAddPane: add });
    refreshDeckBackCards(f.host);
    expect(cardTops()).toEqual(['28px', '66px', '104px']);
    expect(f.host.querySelectorAll('.seam-deck-add-cap')).toHaveLength(1);
    f.host.querySelector('.seam-deck-add-cap').focus();
    refreshDeckBackCards(f.host);
    expect(doc.activeElement.matches('.seam-deck-add-cap')).toBe(true);
    doc.activeElement.click();
    expect(add).toHaveBeenCalledWith({ mode: 'standalone' });
    refreshDeckBackCards(f.host, { onAddPane: null });
    expect(cardTops()).toEqual(['0px', '38px', '76px']);
    expect(f.host.querySelector('.seam-deck-add-cap')).toBeNull();
    f.close();
  });

  it.each([
    { mode: 'cockpit', soloClient: true, kind: 'terminal', zoomed: false, responseAfterLayout: true, add: '.seam-wing-add-slot' },
    { mode: 'cockpit', soloClient: true, kind: 'browser', zoomed: true, lateRestore: true, add: '.seam-wing-add-slot' },
    { mode: 'cockpit', soloClient: false, kind: 'terminal', zoomed: false, add: '.seam-wing-add-slot' },
    { mode: 'deck', soloClient: true, kind: 'terminal', zoomed: false, add: '.seam-deck-add-cap' },
  ])('keeps the original group in $mode when adding a $kind pane (soloClient=$soloClient)', async ({
    mode, soloClient, kind, zoomed, lateRestore, responseAfterLayout, add,
  }) => {
    const f = createSessionFixture();
    f.win.ContextMenu = { open: vi.fn() };
    const onAction = vi.fn();
    if (responseAfterLayout) onAction.mockResolvedValue({ id: '%4' });
    const persisted = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host, target, onAction,
      onStageViewChange: (state, meta) => { if (meta.persist) persisted.push(state); },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateThreePanes(socket, { soloClient, stageLayout: true });
      session.setStageMode(mode);
      expect(session.splitPaneIntoStage('%2', 'right')).toBe(true);
      emitLayout(socket, { activePaneId: '%2' });
      const originalGroup = session.getStageViewState().stageGroup;
      const restoreOverride = soloClient && mode === 'cockpit';
      if (restoreOverride) {
        session._stageLayoutOverrideActive = true;
        session._hasMeasuredCellMetrics = () => true;
        session._savedTileEnv = { env: session._stageViewportEnv(), cols: 120, rows: 36 };
      }
      let restoreTimeout;
      if (lateRestore) {
        const setTimeout = f.win.setTimeout.bind(f.win);
        vi.spyOn(f.win, 'setTimeout').mockImplementation((cb, delay, ...args) => {
          if (delay !== 1000) return setTimeout(cb, delay, ...args);
          restoreTimeout = cb;
        });
        session._lastAutoRezoomAt = Date.now();
      }
      socket.sent.length = 0;
      const button = f.host.querySelector(add);
      if (kind === 'browser') {
        button.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        f.win.ContextMenu.open.mock.calls[0][0].items[1].action();
      } else {
        button.click();
      }
      expect(onAction).toHaveBeenCalledWith('add-pane', { paneId: '%2', kind });

      emitLayout(socket, { activePaneId: responseAfterLayout ? '%4' : '%2', paneCount: 4, newPaneKind: kind, zoomed });
      await Promise.resolve();
      expect(session.activePaneId).toBe('%4');
      expect(f.host.querySelector('.seam-cockpit-stage .seam-pane, .seam-deck-front .seam-pane').dataset.paneId).toBe('%4');
      const groupCard = mode === 'cockpit' ? '.seam-wing-card.is-pane-group' : '.seam-deck-back[data-group-id]';
      expect(f.host.querySelector(groupCard)).not.toBeNull();
      expect(persisted.at(-1).stageGroups[0]).toMatchObject({ root: originalGroup, activePaneId: '%2' });
      if (soloClient) {
        if (restoreOverride) {
          expect(socket.sent.find((msg) => msg.type === 'sync-stage-panes' && msg.panes === null)?.restoreTile).toEqual({ cols: 120, rows: 36 });
          emitLayout(socket, { activePaneId: '%2', paneCount: 4, newPaneKind: kind, zoomed: false });
          expect(session.activePaneId).toBe('%4');
          expect(socket.sent.some((msg) => msg.type === 'zoom-pane')).toBe(false);
          if (lateRestore) {
            restoreTimeout();
            expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%4', zoomed: true });
            emitLayout(socket, { activePaneId: '%4', paneCount: 4, newPaneKind: kind, zoomed: true });
            socket.sent.length = 0;
          }
          emitLayout(socket, { activePaneId: lateRestore ? '%4' : '%2', paneCount: 4, newPaneKind: kind, zoomed: false, layoutString: 'restored' });
        }
        expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%4', zoomed: true });
      } else {
        emitLayout(socket, { activePaneId: '%2', paneCount: 4 });
        expect(session.activePaneId).toBe('%4');
        expect(socket.sent.some((msg) => msg.type === 'zoom-pane' || msg.type === 'select-pane')).toBe(false);
      }
    } finally {
      session.dispose();
      f.close();
    }
  });

  it.each(['.seam-ribbon-add-col', '.seam-ribbon-mini-add'])('adds and selects a new ribbon column through %s', async (selector) => {
    const f = createSessionFixture();
    const onAction = vi.fn();
    const session = new SeamWindowSession(f.win, { container: f.host, target, onAction });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateThreePanes(socket);
      session.setStageMode('ribbon');
      expect(f.host.querySelector('.seam-ribbon-track').lastElementChild.classList.contains('seam-ribbon-add-col')).toBe(true);
      expect(f.host.querySelector('.seam-ribbon-minimap').lastElementChild.classList.contains('seam-ribbon-mini-add')).toBe(true);
      f.host.querySelector(selector).click();
      expect(onAction).toHaveBeenCalledWith('add-pane', { paneId: '%1', kind: 'terminal' });
      emitLayout(socket, { paneCount: 4 });
      expect(f.host.querySelector('.seam-ribbon-mini-item.is-active').textContent).toMatch(/^#4 /);
      expect(socket.sent).toContainEqual({ type: 'select-pane', paneId: '%4' });
      emitLayout(socket, { paneCount: 4 });
      expect(session.activePaneId).toBe('%4');
      emitLayout(socket, { paneCount: 4, activePaneId: '%4' });
      emitLayout(socket, { paneCount: 4, activePaneId: '%2' });
      expect(session.activePaneId).toBe('%2');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('uses the workplane center for add buttons and pointer coordinates for blank double-clicks', async () => {
    const f = createSessionFixture();
    f.win.ContextMenu = { open: vi.fn() };
    const onAction = vi.fn();
    const session = new SeamWindowSession(f.win, { container: f.host, target, onAction });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateThreePanes(socket);
      Object.assign(session.workplaneState, { panX: 100, panY: 110, zoom: 1.25 });
      session.workplaneState.positions.set('%1', { x: 150, y: 76 });
      session.setStageMode('workplane');
      const viewport = f.host.querySelector('.seam-workplane-viewport');
      viewport.getBoundingClientRect = () => ({ left: 40, top: 20 });
      const button = viewport.querySelector('.seam-wp-zoom-controls').firstElementChild;
      expect(button.classList.contains('is-add')).toBe(true);
      button.click();
      expect(onAction).toHaveBeenLastCalledWith('add-pane', { paneId: '%1', kind: 'terminal', pos: { x: 178, y: 104 } });
      button.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      f.win.ContextMenu.open.mock.calls[0][0].items[2].action();
      expect(onAction).toHaveBeenLastCalledWith('add-pane', { paneId: '%1', kind: 'doc', pos: { x: 178, y: 104 } });

      viewport.dispatchEvent(new f.win.MouseEvent('dblclick', { clientX: 590, clientY: 430, bubbles: true }));
      const pos = { x: 190, y: 124 };
      expect(onAction).toHaveBeenLastCalledWith('add-pane', { paneId: '%1', kind: 'terminal', pos });
      emitLayout(socket, { paneCount: 4 });
      const newSheet = f.host.querySelector('.seam-wp-sheet.is-active[data-pane-id="%4"]');
      expect(newSheet.style.left).toBe('190px');
      expect(newSheet.style.top).toBe('124px');
      newSheet.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
      expect(session.stageMode).toBe('cockpit');
      expect(onAction).toHaveBeenCalledTimes(3);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('routes all four add kinds to the existing pane API including Git root and cwd payloads', async () => {
    const f = createSessionFixture();
    let gitRoot = '/repo';
    const post = vi.fn().mockResolvedValue({ id: '%42' });
    Object.assign(f.win.Api, {
      post,
      get: async (path) => (path.includes('/api/git/status') ? { root: gitRoot } : { available: true, protocol: 1 }),
    });
    f.win.ContextMenu = { open: vi.fn() };
    const wb = createWorkbench(f.win, { storageScope: 'stage-add-api-test' });
    try {
      const view = await wb.create(target);
      await wb.render(target.serverId, view.id, { container: f.host });
      const session = wb.focusedSession();
      await session.ready;
      hydrateThreePanes(f.sockets[0]);
      vi.spyOn(session, 'requestContext').mockResolvedValue(session.context);
      const recordSplitIntent = vi.spyOn(session, 'recordStageSplitIntent');
      session.setStageMode('cockpit');
      const button = f.host.querySelector('.seam-wing-add-slot');
      expect(button).not.toBeNull();
      expect(button.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))).toBe(false);
      const menu = f.win.ContextMenu.open.mock.calls[0][0];
      expect(menu.items.map(({ label }) => label)).toEqual(['新建终端', '新建网页窗格', '新建文档窗格', '新建 Git 变更窗格']);
      for (const item of menu.items) await item.action();
      gitRoot = null;
      await menu.items[3].action();
      const path = '/n/dev/windows/%401/panes';
      const split = { paneId: '%1', direction: 'horizontal' };
      expect(post.mock.calls).toEqual([
        [path, split],
        [path, { ...split, kind: 'browser' }],
        [path, { ...split, kind: 'doc' }],
        [path, { ...split, kind: 'diff', payload: { path: '/repo' } }],
        [path, { ...split, kind: 'diff', payload: { path: '/app', paneId: '%1' } }],
      ]);
      expect(recordSplitIntent).not.toHaveBeenCalled();

      post.mockRejectedValueOnce(new Error('split failed'));
      await menu.items[0].action();
      emitLayout(f.sockets[0], { paneCount: 4 });
      expect(session.activePaneId).toBe('%1');
    } finally {
      wb.unmount();
      f.close();
    }
  });

  it('uses each create response ID when requests finish on either side of the layout update', async () => {
    const f = createSessionFixture();
    const requests = [];
    const onAction = () => new Promise((resolve) => requests.push(resolve));
    const session = new SeamWindowSession(f.win, { container: f.host, target, onAction });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateThreePanes(socket);
      session.setStageMode('workplane');
      const viewport = f.host.querySelector('.seam-workplane-viewport');
      viewport.dispatchEvent(new f.win.MouseEvent('dblclick', { clientX: 400, clientY: 300, bubbles: true }));
      viewport.dispatchEvent(new f.win.MouseEvent('dblclick', { clientX: 800, clientY: 400, bubbles: true }));
      emitLayout(socket, { paneCount: 4 });
      expect(session.activePaneId).toBe('%1');

      requests[0]({ id: '%5' });
      await Promise.resolve();
      emitLayout(socket, { paneCount: 6 });
      expect(session.activePaneId).toBe('%5');
      expect(session.workplaneState.positions.get('%5')).toEqual({ x: 230, y: 184 });
      requests[1]({ id: '%6' });
      await Promise.resolve();
      expect(session.activePaneId).toBe('%6');
      expect(session.workplaneState.positions.get('%6')).toEqual({ x: 630, y: 284 });
    } finally {
      session.dispose();
      f.close();
    }
  });
});

describe('SeamWindowSession spatial stage integration', () => {
  it('switches modes via setStageMode, guards in-flight layout unzoom, and promotes clicked wing/deck cards', async () => {
    const f = createSessionFixture();
    const stageEvents = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onStageViewChange: (st) => stageEvents.push(st),
    });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      expect(session.stageMode).toBe('tile');

      session.setStageMode('cockpit');
      expect(session.stageMode).toBe('cockpit');
      expect(stageEvents.at(-1)?.mode).toBe('cockpit');
      expect(f.host.querySelectorAll('.seam-wing-card')).toHaveLength(3);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%1"]')?.classList.contains('is-active')).toBe(true);
      expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(1);
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%1');

      // In-flight stale layout with zoomed:false must not bounce cockpit back to tile
      emitLayout(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);

      // Clicking wing card immediately promotes clicked pane to Z=0 stage while keeping active card highlighted
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').click();
      expect(session.activePaneId).toBe('%2');
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%2');
      expect(f.host.querySelectorAll('.seam-wing-card')).toHaveLength(3);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"]')?.classList.contains('is-active')).toBe(true);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%1"]')?.classList.contains('is-active')).toBe(false);

      session.setCockpitLayout('edge');
      expect(f.host.querySelector('.seam-edge-strip')).not.toBeNull();

      session.setStageMode('deck');
      expect(f.host.querySelectorAll('.seam-deck-back')).toHaveLength(2);
      f.host.querySelector('.seam-deck-back[data-pane-id="%3"]').click();
      expect(session.activePaneId).toBe('%3');
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%3');

      session.setStageMode('ribbon');
      expect(f.host.querySelectorAll('.seam-ribbon-col[data-pane-id]')).toHaveLength(3);

      session.setStageMode('workplane');
      expect(f.host.querySelector('.seam-workplane-viewport')).not.toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('auto-squeezes cockpit to deck below 440px and restores above 460px', async () => {
    const f = createSessionFixture({ width: 900 });
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      session.setStageMode('cockpit');
      expect(f.host.querySelector('.seam-cockpit-layout')).not.toBeNull();

      f.setWidth(420);
      f.resizeObservers.forEach((o) => o.callback());
      expect(f.host.querySelector('.seam-deck-stage')).not.toBeNull();

      f.setWidth(470);
      f.resizeObservers.forEach((o) => o.callback());
      expect(f.host.querySelector('.seam-cockpit-layout')).not.toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('omits tier-menu chevron button on cockpit and deck pane rails', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      session.setStageMode('cockpit');
      expect(f.host.querySelector('[data-pane-action="tier-menu"]')).toBeNull();
      expect(f.host.querySelector('.seam-tier-menu')).toBeNull();
      session.setStageMode('deck');
      expect(f.host.querySelector('[data-pane-action="tier-menu"]')).toBeNull();
      expect(f.host.querySelector('.seam-tier-menu')).toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('preserves cockpit mode across pane-exit + unzoomed ready/layout and re-zooms surviving pane', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      const socket = f.sockets[0];

      session.setStageMode('cockpit');
      // Confirm initial zoom settled before killing active pane %1
      emitLayout(socket, { zoomed: true, activePaneId: '%1' });
      socket.sent.length = 0;

      // Kill active pane %1: pane-exit -> ready(zoomed:false) -> layout(zoomed:false, remaining %2+%3)
      socket.onmessage({ data: JSON.stringify({ type: 'pane-exit', paneId: '%1', reason: 'pane_closed' }) });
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
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%2',
        layoutString: 'mock-2',
        tree: {
          type: 'split',
          dir: 'row',
          width: 120,
          height: 36,
          children: [
            { type: 'pane', paneId: '%2', width: 60, height: 36 },
            { type: 'pane', paneId: '%3', width: 59, height: 36 },
          ],
        },
        panes: [
          { id: '%2', index: 0, active: true, width: 60, height: 36, cwd: '/app', command: 'codex' },
          { id: '%3', index: 1, active: false, width: 59, height: 36, cwd: '/app', command: 'npm' },
        ],
      }) });

      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);
      expect(session.activePaneId).toBe('%2');
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%2');
      expect(f.host.querySelectorAll('.seam-wing-card')).toHaveLength(2);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"]')?.classList.contains('is-active')).toBe(true);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%3"]')?.classList.contains('is-active')).toBe(false);
      expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%2', zoomed: true });
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('preserves deck mode on direct layout pane removal, handles 2->1 collapse, and still allows explicit unzoom', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      const socket = f.sockets[0];

      session.setStageMode('deck');
      emitLayout(socket, { zoomed: true, activePaneId: '%1' });
      socket.sent.length = 0;

      // Direct layout removal without prior pane-exit (3 -> 2 panes)
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%2',
        layoutString: 'mock-2',
        tree: {
          type: 'split',
          dir: 'row',
          width: 120,
          height: 36,
          children: [
            { type: 'pane', paneId: '%2', width: 60, height: 36 },
            { type: 'pane', paneId: '%3', width: 59, height: 36 },
          ],
        },
        panes: [
          { id: '%2', index: 0, active: true, width: 60, height: 36, cwd: '/app', command: 'codex' },
          { id: '%3', index: 1, active: false, width: 59, height: 36, cwd: '/app', command: 'npm' },
        ],
      }) });

      expect(session.stageMode).toBe('deck');
      expect(session.activePaneId).toBe('%2');
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%2');
      expect(f.host.querySelectorAll('.seam-deck-back')).toHaveLength(1);
      expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%2', zoomed: true });

      // External unzoom on 2 panes must keep deck mode (and re-zoom once per 2s) without reverting to tile
      socket.sent.length = 0;
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: true,
        activePaneId: '%2',
        layoutString: 'mock-2',
        tree: {
          type: 'split',
          dir: 'row',
          width: 120,
          height: 36,
          children: [
            { type: 'pane', paneId: '%2', width: 60, height: 36 },
            { type: 'pane', paneId: '%3', width: 59, height: 36 },
          ],
        },
        panes: [
          { id: '%2', index: 0, active: true, width: 60, height: 36, cwd: '/app', command: 'codex' },
          { id: '%3', index: 1, active: false, width: 59, height: 36, cwd: '/app', command: 'npm' },
        ],
      }) });
      socket.sent.length = 0;
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%2',
        layoutString: 'mock-2',
        tree: {
          type: 'split',
          dir: 'row',
          width: 120,
          height: 36,
          children: [
            { type: 'pane', paneId: '%2', width: 60, height: 36 },
            { type: 'pane', paneId: '%3', width: 59, height: 36 },
          ],
        },
        panes: [
          { id: '%2', index: 0, active: true, width: 60, height: 36, cwd: '/app', command: 'codex' },
          { id: '%3', index: 1, active: false, width: 59, height: 36, cwd: '/app', command: 'npm' },
        ],
      }) });
      expect(session.stageMode).toBe('deck');
      expect(session.zoomed).toBe(true);
      expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%2', zoomed: true });

      // Explicit exit to tile via _togglePaneZoom restores tile mode
      expect(session._togglePaneZoom('%2')).toBe(true);
      expect(session.stageMode).toBe('tile');
      expect(session.zoomed).toBe(false);

      // Re-enter cockpit then delete down to 1 pane (2 -> 1) -> keeps stageMode without invalid zoom-pane
      session.setStageMode('cockpit');
      socket.sent.length = 0;
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%2',
        layoutString: 'mock-1',
        tree: { type: 'pane', paneId: '%2', width: 120, height: 36 },
        panes: [{ id: '%2', index: 0, active: true, width: 120, height: 36, cwd: '/app', command: 'codex' }],
      }) });
      expect(session.stageMode).toBe('cockpit');
      expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('styles desktop tile panes as 12px rounded cards with 8px transparent divider gutters while keeping mobile full-bleed', () => {
    const css = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.wb-stage:not\(\.wb-mobile\)\s+\.seam-pane\s*\{[\s\S]*border-radius:\s*12px;/);
    expect(css).toMatch(/\.wb-stage:not\(\.wb-mobile\)\s+\.seam-divider\s*\{[\s\S]*flex:\s*0\s+0\s+8px;[\s\S]*background:\s*transparent;/);
  });

  it('keeps cockpit/deck spatial mode across sidebar selectPane without bouncing back to tile', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      const socket = f.sockets[0];

      session.setStageMode('cockpit');
      emitLayout(socket, { zoomed: true, activePaneId: '%1' });
      socket.sent.length = 0;

      // Simulate sidebar .tree-agent-btn click switching from %1 to %2
      session.selectPane('%2');
      const focusIdx = socket.sent.findIndex((m) => m.type === 'pane-focus' && m.paneId === '%2');
      const zoomIdx = socket.sent.findIndex((m) => m.type === 'zoom-pane' && m.paneId === '%2' && m.zoomed === true);
      expect(focusIdx).toBeGreaterThanOrEqual(0);
      expect(zoomIdx).toBeGreaterThan(focusIdx);
      expect(socket.sent.some((m) => m.type === 'select-pane')).toBe(false);

      // Tmux intermediate unzoomed layout during zoom switch must keep cockpit mode
      emitLayout(socket, { zoomed: false, activePaneId: '%2' });
      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);
      expect(session.activePaneId).toBe('%2');
      expect(f.host.querySelector('.seam-pane')?.dataset.paneId).toBe('%2');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('reuses cockpit DOM in place on same-key layout updates without detaching active pane', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      session.setStageMode('cockpit');
      const layoutBefore = f.host.querySelector('.seam-cockpit-layout');
      const activePaneEl = session.panes.get('%1')?.el;
      expect(layoutBefore).not.toBeNull();

      emitLayout(f.sockets[0], { zoomed: true, activePaneId: '%1' });
      expect(f.host.querySelector('.seam-cockpit-layout')).toBe(layoutBefore);
      expect(f.host.querySelector('.seam-cockpit-stage')?.contains(activePaneEl)).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('skips main pane WAAPI transforms in nativeMode and syncs native geometry synchronously on selectPane', async () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const win = dom.window;
    const mainEl = win.document.createElement('div');
    mainEl.className = 'seam-pane';
    mainEl.dataset.flipId = 'seam-pane-%1';
    mainEl.dataset.flipRole = 'main';
    const placeholder = win.document.createElement('div');
    placeholder.className = 'seam-native-terminal';
    mainEl.append(placeholder);
    const wingEl = win.document.createElement('button');
    wingEl.className = 'seam-wing-card';
    wingEl.dataset.flipId = 'seam-pane-%2';
    wingEl.dataset.flipRole = 'wing';
    mainEl.animate = vi.fn();
    wingEl.animate = vi.fn(() => ({ onfinish: null, oncancel: null }));
    mainEl.getAnimations = () => [];
    wingEl.getAnimations = () => [];
    mainEl.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });
    wingEl.getBoundingClientRect = () => ({ left: 720, top: 10, width: 220, height: 100 });
    const stage = win.document.getElementById('stage');
    stage.append(mainEl, wingEl);

    const beforeMap = new Map([
      ['seam-pane-%1', { left: 720, top: 10, width: 220, height: 100, role: 'wing' }],
      ['seam-pane-%2', { left: 10, top: 10, width: 700, height: 600, role: 'main' }],
    ]);
    playFlip(stage, beforeMap, { nativeMode: true, activePaneId: '%1' });
    expect(mainEl.animate).not.toHaveBeenCalled();
    expect(wingEl.animate).toHaveBeenCalledTimes(1);
    dom.window.close();

    // Verify SeamWindowSession.selectPane calls native geometry+focus synchronously in nativeMode
    const f = createSessionFixture();
    const posted = [];
    f.win.__anymuxNativeTerminal = true;
    f.win.webkit = {
      messageHandlers: {
        anymuxNativeTerminal: { postMessage: (msg) => posted.push(msg) },
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const openMsg = posted.find((m) => m.action === 'open');
      expect(openMsg).toBeDefined();
      f.win.__anymuxNativeTerminalEvent({ id: openMsg.id, type: 'open' });
      const ws = session.ws;
      ws.onmessage({ data: JSON.stringify({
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
      }) });
      emitLayout(ws, { zoomed: false, activePaneId: '%1' });
      session.setStageMode('cockpit');
      emitLayout(ws, { zoomed: true, activePaneId: '%1' });
      for (const pane of session.panes.values()) {
        if (pane.nativePlaceholder) {
          pane.nativePlaceholder.getBoundingClientRect = () => ({ x: 8, y: 38, left: 8, top: 38, width: 700, height: 620 });
        }
      }
      f.host.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 680 });
      session.viewport.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 680 });
      posted.length = 0;

      session.selectPane('%2');
      const geoMsg = posted.find((m) => m.action === 'geometry');
      expect(geoMsg).toBeDefined();
      expect(geoMsg.focusedPaneId).toBe('%2');
      expect(geoMsg.panes.some((p) => p.paneId === '%2' && p.visible)).toBe(true);
      expect(posted.some((m) => m.action === 'focus' && m.paneId === '%2')).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('measures cockpit/deck active stage inner box instead of full treeHost to prevent right/bottom overflow', async () => {
    const f = createSessionFixture({ width: 1400, height: 700 });
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
      const socket = f.sockets[0];

      // Provide real host and cell metrics
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 1400 },
        clientHeight: { configurable: true, get: () => 700 },
      });
      const entry = session.panes.get('%1');
      entry.term._core._renderService.dimensions.css.cell = { width: 8, height: 18 };

      // In cockpit mode, active pane el occupies left stage (e.g., 1120px vs 1400px treeHost)
      session.setStageMode('cockpit');
      Object.defineProperties(entry.el, {
        clientWidth: { configurable: true, get: () => 1120 },
        clientHeight: { configurable: true, get: () => 680 },
      });

      const cockpitGrid = session._measureWindowGrid();
      // Expected cols = floor((1120 - 16) / 8) = 138 (NOT floor((1400 - 16) / 8) = 173!)
      expect(cockpitGrid.cols).toBe(Math.floor((1120 - 16) / 8));
      expect(cockpitGrid.cols).toBeLessThan(150);

      socket.sent.length = 0;
      vi.useFakeTimers();
      emitLayout(socket, { zoomed: true, activePaneId: '%1', windowCols: 173, windowRows: 36 });
      vi.advanceTimersByTime(100);
      vi.useRealTimers();
      const resizeMsg = socket.sent.find((m) => m.type === 'resize-window');
      expect(resizeMsg).toEqual({ type: 'resize-window', cols: cockpitGrid.cols, rows: cockpitGrid.rows });

      // In deck mode, active card sits lower so its height is smaller (e.g. 520px vs 700px treeHost)
      session.setStageMode('deck');
      Object.defineProperties(entry.el, {
        clientWidth: { configurable: true, get: () => 1384 },
        clientHeight: { configurable: true, get: () => 520 },
      });
      const deckGrid = session._measureWindowGrid();
      expect(deckGrid.rows).toBe(Math.floor((520 - (30 + 10)) / 18));
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('syncs zoomed-startup ready+layout race to cockpit and fits narrower stage cols instead of full treeHost', async () => {
    const f = createSessionFixture({ width: 1000, height: 700 });
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 1000 },
        clientHeight: { configurable: true, get: () => 700 },
      });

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
        zoomed: true,
        sizeLease: 'owner',
        inputAllowed: true,
        foreignClient: false,
      }) });
      emitLayout(socket, { zoomed: true, activePaneId: '%1' });

      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);
      expect(f.host.querySelector('.seam-cockpit-layout')).not.toBeNull();

      const entry = session.panes.get('%1');
      entry.term._core._renderService.dimensions.css.cell = { width: 8, height: 18 };
      Object.defineProperties(entry.el, {
        clientWidth: { configurable: true, get: () => 720 },
        clientHeight: { configurable: true, get: () => 684 },
      });

      const grid = session._measureWindowGrid();
      expect(grid.cols).toBe(Math.floor((720 - 16) / 8));
      expect(grid.cols).toBe(88);

      socket.sent.length = 0;
      vi.useFakeTimers();
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 120, rows: 36, text: 'claude' }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 40, rows: 36, text: 'codex' }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%3', seq: 0, cols: 38, rows: 36, text: 'npm' }) });
      vi.advanceTimersByTime(100);
      vi.useRealTimers();

      expect(socket.sent).toContainEqual({ type: 'resize-window', cols: 88, rows: Math.floor((684 - 40) / 18) });
    } finally {
      vi.useRealTimers();
      session.dispose();
      f.close();
    }
  });

  it('binds and persists Stage View strictly per window with full isolation across switches and reloads in createWorkbench', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
      url: 'https://panel.test',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    win.Api = {
      nodeUrl: (s, p) => '/n/' + s + p,
      workspaceUrl: (s, p) => '/n/' + s + p,
      get: async () => ({ available: true, protocol: 1 }),
    };
    win.MobileUI = { isMobile: () => false };

    const constructed = [];
    class FakeSession {
      constructor(_global, opts) {
        this.opts = opts;
        this.target = opts.target;
        this.status = 'live';
        this.disposed = false;
        this.mode = opts.stageMode || 'tile';
        this.cockpitLayout = opts.cockpitLayout || 'right';
        this.ribbonWidthPct = opts.ribbonWidthPct || 68;
        this.ready = Promise.resolve();
        this.appliedPrefs = [];
        constructed.push(this);
      }
      getStageViewState() {
        return { mode: this.mode, cockpitLayout: this.cockpitLayout, ribbonWidthPct: this.ribbonWidthPct, paneCount: 2, activePaneId: '%1', panes: [] };
      }
      applyStageViewPrefs(prefs) {
        this.appliedPrefs.push(prefs);
        if (prefs?.mode) this.mode = prefs.mode;
        if (prefs?.cockpitLayout) this.cockpitLayout = prefs.cockpitLayout;
        if (prefs?.ribbonWidthPct) this.ribbonWidthPct = prefs.ribbonWidthPct;
      }
      fit() {}
      focus() {}
      setParked() {}
      dispose() { this.disposed = true; }
    }

    const wb = createWorkbench(win, { Session: FakeSession, storageScope: 'stage-prefs-test' });
    const host = win.document.getElementById('host');
    const v1 = await wb.create({ serverId: 'local', instanceId: '42:123', sessionId: '$1', windowId: '@1', title: 'W1' });
    const v2 = await wb.create({ serverId: 'local', instanceId: '42:123', sessionId: '$1', windowId: '@2', title: 'W2' });

    await wb.render('local', v1.id, { container: host });
    const s1 = constructed[0];
    expect(s1.mode).toBe('tile');

    // User switches v1 to cockpit left wing -> persisted strictly on v1
    s1.mode = 'cockpit';
    s1.cockpitLayout = 'left';
    s1.opts.onStageViewChange(s1.getStageViewState(), { persist: true });
    expect(wb.get(v1.id).stageView).toEqual({ mode: 'cockpit', cockpitLayout: 'left', ribbonWidthPct: 68 });

    // Opening window v2 must start isolated in tile/right, unaffected by v1
    await wb.render('local', v2.id, { container: host });
    const s2 = constructed[1];
    expect(s2.opts.stageMode).toBe('tile');
    expect(s2.opts.cockpitLayout).toBe('right');
    expect(wb.get(v2.id).stageView).toBeUndefined();

    // User switches v2 to deck -> switching back to cached v1 must keep v1 in cockpit/left with 0 cross-window overwrites
    s2.mode = 'deck';
    s2.opts.onStageViewChange(s2.getStageViewState(), { persist: true });
    expect(wb.get(v2.id).stageView).toEqual({ mode: 'deck', cockpitLayout: 'right', ribbonWidthPct: 68 });
    await wb.render('local', v1.id, { container: host });
    expect(s1.appliedPrefs).toHaveLength(0);
    expect(s1.mode).toBe('cockpit');
    expect(s1.cockpitLayout).toBe('left');
    wb.unmount();

    // Simulate reload / fresh createWorkbench instance over same localStorage -> both windows restore independently
    const wbReloaded = createWorkbench(win, { Session: FakeSession, storageScope: 'stage-prefs-test' });
    await wbReloaded.render('local', v1.id, { container: host });
    expect(constructed.at(-1).opts).toMatchObject({ stageMode: 'cockpit', cockpitLayout: 'left', ribbonWidthPct: 68 });
    await wbReloaded.render('local', v2.id, { container: host });
    expect(constructed.at(-1).opts).toMatchObject({ stageMode: 'deck', cockpitLayout: 'right', ribbonWidthPct: 68 });

    wbReloaded.unmount();
    dom.window.close();
  });

  it('decouples stageMode and local activePaneId from tmux zoom/peer layouts when soloClient is false and restores solo zoom when peer leaves', async () => {
    for (const leaseMode of ['owner', 'observer']) {
      const f = createSessionFixture();
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      try {
        await session.ready;
        hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
        const socket = f.sockets[0];

        // Start solo in cockpit on %2 (zoomed in tmux)
        session.selectPane('%2');
        session.setStageMode('cockpit');
        emitLayout(socket, { zoomed: true, activePaneId: '%2' });
        expect(session.stageMode).toBe('cockpit');
        expect(session.zoomed).toBe(true);
        expect(session.activePaneId).toBe('%2');

        // Peer client joins -> ready arrives with soloClient:false before auto-unzoom layout
        socket.sent.length = 0;
        socket.onmessage({ data: JSON.stringify({
          type: 'ready',
          protocol: 1,
          instanceId: '42:123',
          sessionId: '$1',
          windowId: '@1',
          windowCols: 120,
          windowRows: 36,
          zoomed: true,
          sizeLease: leaseMode,
          inputAllowed: leaseMode === 'owner',
          foreignClient: false,
          soloClient: false,
        }) });
        emitLayout(socket, { zoomed: false, activePaneId: '%1' });

        // Must preserve cockpit + local %2 without sending zoom-pane or bouncing back to tile
        expect(session.stageMode).toBe('cockpit');
        expect(session.zoomed).toBe(false);
        expect(session.activePaneId).toBe('%2');
        expect(f.host.querySelector('.seam-cockpit-stage .seam-pane')?.dataset.paneId).toBe('%2');
        expect(session.panes.get('%2').zoomBtn.classList.contains('is-zoomed')).toBe(true);
        expect(f.host.querySelector('[data-pane-action="tier-menu"]')).toBeNull();
        expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

        // Switching to %3 and toggling deck <-> tile <-> cockpit sends ZERO zoom-pane and updates pane-focus
        socket.sent.length = 0;
        session.selectPane('%3');
        expect(session.activePaneId).toBe('%3');
        expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);
        expect(socket.sent).toContainEqual({ type: 'pane-focus', paneId: '%3', visiblePaneIds: ['%3'] });
        if (leaseMode === 'observer') {
          expect(socket.sent.some((m) => m.type === 'select-pane')).toBe(false);
        }

        session.setStageMode('deck');
        expect(session.stageMode).toBe('deck');
        expect(f.host.querySelector('.seam-deck-front .seam-pane')?.dataset.paneId).toBe('%3');
        expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

        session.setStageMode('tile');
        expect(session.stageMode).toBe('tile');
        expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(3);
        expect(socket.sent).toContainEqual({ type: 'pane-focus', paneId: '%3', visiblePaneIds: null });
        expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

        // Remote peer switches tmux activePaneId to %1 and zooms -> local tile + %3 stay untouched!
        emitLayout(socket, { zoomed: true, activePaneId: '%1' });
        expect(session.stageMode).toBe('tile');
        expect(session.activePaneId).toBe('%3');

        // Switch back to cockpit locally -> when peer leaves (soloClient:true, owner), auto-restores full-stage zoom
        session.setStageMode('cockpit');
        emitLayout(socket, { zoomed: false, activePaneId: '%1' });
        expect(session.stageMode).toBe('cockpit');
        expect(session.activePaneId).toBe('%3');

        socket.sent.length = 0;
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
        }) });
        expect(session.zoomed).toBe(true);
        expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%3', zoomed: true });
      } finally {
        session.dispose();
        f.close();
      }
    }
  });
});

describe('LayoutPicker #lp-view-popover', () => {
  it('renders pure-icon Layer 1, de-duplicated Layer 2, stays open across layer clicks, and saves views', () => {
    const dom = new JSDOM('<!doctype html><html><body><button data-wb-quick="layout"></button></body></html>', {
      url: 'https://panel.test',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    let mode = 'tile';
    let cockpitLayout = 'right';
    const panes = [
      { id: '%1', index: 0, title: 'claude', status: 'working', active: true },
      { id: '%2', index: 1, title: 'codex', status: 'needs_you', active: false },
    ];
    const mockSession = {
      setStageMode: vi.fn((m) => { mode = m; }),
      setCockpitLayout: vi.fn((c) => { mode = 'cockpit'; cockpitLayout = c; }),
      setRibbonWidthPct: vi.fn(),
      setWorkplaneZoom: vi.fn(),
      resetWorkplaneView: vi.fn(),
      selectPane: vi.fn(),
      getStageViewState: () => ({
        mode,
        cockpitLayout,
        ribbonWidthPct: 68,
        workplaneZoom: 1,
        activePaneId: '%1',
        paneCount: panes.length,
        panes,
      }),
    };
    win.Workbench = { focusedSession: () => mockSession };
    win.TerminalTarget = { serverId: 'local', windowId: '@1' };
    win.Api = {
      workspaceUrl: (_id, p) => p,
      get: vi.fn(async () => ({ panes: [], width: 120, height: 36 })),
      post: vi.fn(async () => ({})),
    };
    win.escapeHtml = (s) => String(s ?? '');
    win.eval(LAYOUT_PICKER_SRC);

    const anchor = win.document.querySelector('[data-wb-quick="layout"]');
    win.LayoutPicker.open(anchor);
    const pop = win.document.getElementById('lp-view-popover');
    expect(pop).not.toBeNull();
    expect(pop.hidden).toBe(false);
    expect(pop.getAttribute('role')).toBe('dialog');
    expect(pop.hasAttribute('aria-modal')).toBe(false);
    expect(pop.querySelectorAll('[data-vmode]')).toHaveLength(5);

    // Tile starts with 5 preset buttons
    expect(pop.querySelectorAll('[data-preset]')).toHaveLength(5);

    // Switch to Cockpit -> popover stays open, Layer 2 has right/left/both/edge without duplicate wing/spine controls
    pop.querySelector('[data-vmode="cockpit"]').click();
    expect(pop.hidden).toBe(false);
    expect(pop.querySelectorAll('[data-cockpit-layout]')).toHaveLength(4);
    expect(pop.querySelector('[data-cockpit-layout="edge"]').getAttribute('aria-label')).toBe('光轨');
    pop.querySelector('[data-cockpit-layout="both"]').click();
    expect(mockSession.setCockpitLayout).toHaveBeenCalledWith('both');
    expect(pop.hidden).toBe(false);

    // Switch to Deck -> empty .lp-params-row is hidden while #lp-save-view stays accessible in the mode bar
    pop.querySelector('[data-vmode="deck"]').click();
    expect(pop.hidden).toBe(false);
    expect(pop.querySelector('.lp-params-row')).toBeNull();
    expect(win.document.getElementById('lp-save-view')).not.toBeNull();

    // Mini preview pane is keyboard-accessible
    const miniPane = pop.querySelector('.lp-preview-pane[data-pane-id="%2"]');
    expect(miniPane.getAttribute('role')).toBe('button');
    expect(miniPane.tabIndex).toBe(0);
    miniPane.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(mockSession.selectPane).toHaveBeenCalledWith('%2');

    // Save current view -> persists to localStorage, renders saved pill + delete control, and deletes cleanly
    win.document.getElementById('lp-save-view').click();
    expect(pop.querySelectorAll('[data-apply-sv]')).toHaveLength(1);
    expect(pop.querySelectorAll('[data-del-sv]')).toHaveLength(1);
    pop.querySelector('[data-del-sv="0"]').click();
    expect(pop.querySelectorAll('[data-apply-sv]')).toHaveLength(0);

    // Narrow viewport placement clamps popover horizontally inside [8px, innerWidth - width - 8px]
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    anchor.getBoundingClientRect = () => ({ left: 20, right: 56, top: 6, bottom: 38, width: 36, height: 32 });
    pop.getBoundingClientRect = () => ({ width: 359, height: 300, left: 0, top: 0, right: 359, bottom: 300 });
    win.dispatchEvent(new win.Event('resize'));
    expect(parseInt(pop.style.left, 10)).toBeGreaterThanOrEqual(8);
    expect(parseInt(pop.style.left, 10) + 359).toBeLessThanOrEqual(375 - 8);

    // Clicking outside closes, Escape closes
    win.document.body.click();
    expect(pop.hidden).toBe(true);
    win.LayoutPicker.open(anchor);
    expect(pop.hidden).toBe(false);
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(pop.hidden).toBe(true);
    dom.window.close();
  });

  it('uses CSS --deck-depth instead of brightness filter, supports keyboard workplane sheets, reduced-motion ribbon scroll, and Wave 3A CSS contracts', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    const p1 = makeMockEntry(doc, '%1', 0, 'Main');
    const p2 = makeMockEntry(doc, '%2', 1, 'Worker');

    renderDeckView({
      doc,
      host,
      activeEntry: p1,
      bgEntries: [p2],
      viewportWidth: 1200,
      getStatus: () => 'working',
      onSelect: vi.fn(),
    });
    const backCard = host.querySelector('.seam-deck-back[data-pane-id="%2"]');
    expect(backCard.style.getPropertyValue('--deck-depth')).toBe('1');
    expect(backCard.style.filter).toBe('');

    const zoomed = [];
    const actions = [];
    const wpState = { zoom: 1, panX: 0, panY: 0, positions: new Map() };
    renderWorkplaneView({
      doc,
      host,
      entries: [p1, p2],
      activePaneId: '%1',
      workplaneState: wpState,
      getStatus: () => 'idle',
      onZoomPane: (id) => zoomed.push(id),
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
      teamWorkers: [{ id: 'w1', name: 'helper', parent_pane_id: '%1', state: 'running', unread_attention: 1 }],
      pendingGates: [{ id: 'g1', dispatch_id: 'w1', status: 'pending', question: 'Continue?' }],
      onTeamAction: (action, payload) => actions.push({ action, payload }),
    });
    const sheet2 = host.querySelector('.seam-wp-sheet[data-pane-id="%2"]');
    expect(sheet2.getAttribute('role')).toBe('button');
    expect(sheet2.tabIndex).toBe(0);
    sheet2.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(zoomed).toEqual(['%2']);

    const workerSheet = host.querySelector('.seam-wp-sheet.is-team-worker[data-worker-id="w1"]');
    expect(workerSheet.dataset.status).toBe('needs_you');
    expect(workerSheet.textContent).toContain('当前');
    expect(workerSheet.querySelector('.seam-wp-worker-btn')).toBeNull();
    const gateBtn = workerSheet.querySelector('.seam-wing-actions .am-btn.is-primary');
    expect(gateBtn.textContent).toBe('确认');
    gateBtn.click();
    expect(actions[0]).toEqual({
      action: 'resolve-gate',
      payload: { gate: expect.objectContaining({ id: 'g1' }), choice: '确认' },
    });

    // Reduced-motion ribbon scrolling falls back to behavior: 'auto'
    win.matchMedia = () => ({ matches: true });
    renderRibbonView({
      doc,
      host,
      entries: [p1, p2],
      activePaneId: '%1',
      ribbonWidthPct: 68,
      getStatus: () => 'idle',
      onSelect: vi.fn(),
    });
    const track = host.querySelector('.seam-ribbon-track');
    Object.defineProperty(track, 'clientWidth', { value: 800, configurable: true });
    const col2 = host.querySelector('.seam-ribbon-col[data-pane-id="%2"]');
    Object.defineProperty(col2, 'offsetLeft', { value: 600, configurable: true });
    Object.defineProperty(col2, 'offsetWidth', { value: 500, configurable: true });
    track.scrollTo = vi.fn();
    focusRibbonPane(host, '%2', { smooth: true });
    expect(track.scrollTo).toHaveBeenCalledWith({ left: 450, behavior: 'auto' });

    const css = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
    expect(css).not.toMatch(/\.seam-wing-card\s*\{[^}]*backdrop-filter:/);
    expect(css).not.toContain('inset 2px 0 0');
    expect(css).toContain('var(--font-mono)');
    expect(css).toContain('.pane-proc-ico.is-claude { color: var(--accent-orange, #ff9e64); }');
    expect(css).toContain('.pane-proc-ico.is-codex { color: var(--accent-cyan, var(--accent-blue)); }');
    expect(css).toContain('.seam-tile-frame { width: 100%; height: 100%; border: 0; background: var(--workspace-bg, var(--bg-primary)); }');
    expect(css).toMatch(/\.wb-pane-search\s*\{[^}]*max-width:\s*calc\(100% - 16px\);/);
    expect(css).toMatch(/\.seam-edge-add\s*\{[^}]*width:\s*24px;\s*height:\s*24px;/);
    expect(css).not.toMatch(/@keyframes seam-rail-pulse\s*\{[^}]*box-shadow:/);
    win.close();
  });
});

describe('native-bridge spatial obstructions', () => {
  it('treats Stage View popovers/menus as non-obscuring obstructions and workplane as obscured modal', () => {
    const dom = new JSDOM('<div id="stage"><div id="pane"></div></div><div id="overlay" hidden></div>');
    const win = dom.window;
    const doc = win.document;
    const stage = doc.getElementById('stage');
    const paneEl = doc.getElementById('pane');
    const overlay = doc.getElementById('overlay');

    stage.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1000, height: 700 });
    paneEl.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1000, height: 700 });
    overlay.getBoundingClientRect = () => ({ x: 500, y: 40, width: 420, height: 320 });
    const panes = new Map([['%1', { paneId: '%1', nativePlaceholder: paneEl }]]);

    for (const cls of ['lp-view-popover', 'seam-edge-drawer is-open', 'rail-radar-popover']) {
      overlay.id = 'overlay';
      overlay.className = cls;
      overlay.hidden = false;
      const geo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
      expect(geo.blocked).toBe(true);
      expect(geo.obscured).toBe(false);
      expect(geo.panes[0].occlusions).toEqual([{ x: 500, y: 40, width: 420, height: 320 }]);
    }

    overlay.className = '';
    overlay.id = 'ms-server-popover';
    overlay.hidden = false;
    const srvGeo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(srvGeo.blocked).toBe(true);
    expect(srvGeo.obscured).toBe(false);
    expect(srvGeo.panes[0].occlusions).toHaveLength(1);

    overlay.id = 'wp';
    overlay.className = 'seam-workplane-viewport';
    overlay.hidden = false;
    const wpGeo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(wpGeo.blocked).toBe(true);
    expect(wpGeo.obscured).toBe(true);

    // Desktop notifications, team roster popover, and CSV/XLSX/Git/File popovers occlude & block Metal overlay.
    for (const cls of ['notification-panel', 'am-roster-popover', 'fp-colfilter-pop', 'fp-menu', 'pane-git-popover']) {
      overlay.id = 'overlay';
      overlay.className = cls;
      overlay.hidden = false;
      const popGeo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
      expect(popGeo.blocked, cls).toBe(true);
      expect(popGeo.obscured, cls).toBe(false);
      expect(popGeo.panes[0].occlusions, cls).toEqual([{ x: 500, y: 40, width: 420, height: 320 }]);
    }

    // Open workspace pane picker menu blocks and occludes Metal overlay.
    overlay.hidden = true;
    const picker = doc.createElement('details');
    picker.className = 'workspace-pane-picker';
    picker.open = true;
    const pickerMenu = doc.createElement('div');
    pickerMenu.className = 'workspace-pane-menu';
    pickerMenu.getBoundingClientRect = () => ({ x: 600, y: 36, width: 210, height: 180 });
    picker.appendChild(pickerMenu);
    doc.body.appendChild(picker);
    const pickerGeo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(pickerGeo.blocked).toBe(true);
    expect(pickerGeo.obscured).toBe(false);
    expect(pickerGeo.panes[0].occlusions).toEqual([{ x: 600, y: 36, width: 210, height: 180 }]);
    picker.remove();

    // Maximized file preview dock (.fp-side-maximized) obscures the full terminal stage.
    overlay.id = 'fp-max';
    overlay.className = 'fp-overlay fp-dock fp-side-maximized';
    overlay.hidden = false;
    const maxGeo = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(maxGeo.blocked).toBe(true);
    expect(maxGeo.obscured).toBe(true);
    dom.window.close();
  });
});

describe('Topbar STAGE_MODE_ICONS 24x24 pixel-grid icon system', () => {
  it('uses unified 24x24 stroke-1.75 wb-mode-thumb SVGs sized to 16x16 in CSS', () => {
    const css = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.wb-mode-thumb\s*\{\s*width:\s*16px;\s*height:\s*16px;/);
    expect(css).toMatch(/\.wb-icon-button\[aria-expanded="true"\]/);
    for (const mode of ['tile', 'cockpit', 'deck', 'ribbon', 'workplane']) {
      const svg = STAGE_MODE_ICONS[mode];
      expect(svg).toContain('class="wb-mode-thumb"');
      expect(svg).toContain('viewBox="0 0 24 24"');
      expect(svg).toContain('stroke-width="1.75"');
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).not.toContain('var(--workspace-panel');
    }
  });
});

describe('Cockpit Team Wing & Workplane Topology SVG Overlay', () => {
  it('renders 3D-coplanar team wing separator, tail clamp wrapper, inline gate/approval, and workplane lineage/attention SVG paths', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const doc = dom.window.document;
    const host = doc.getElementById('host');

    const active = makeMockEntry(doc, '%1', 0, 'Main Coordinator');
    const bg = makeMockEntry(doc, '%2', 1, 'Shell Logs');
    const actionsCalled = [];

    const teamWorkers = [
      { id: 'd1', name: 'db-mig', parent_pane_id: '%1', pane_id: '', worktree_path: '/wt/db-mig', state: 'running', unread_attention: 1, checkpoint_text: 'pnpm db:migrate' },
      { id: 'd2', name: 'ui-rev', parent_pane_id: '%1', pane_id: '', worktree_path: '', state: 'running', checkpoint_text: 'Review CSS' },
    ];
    const pendingGates = [
      { id: 'g1', dispatch_id: 'd2', status: 'pending', title: 'Mode', question: 'Use pointer wake?', options: ['pointer', 'banner'] },
    ];

    renderCockpitView({
      doc,
      host,
      activeEntry: active,
      bgEntries: [bg],
      cockpitLayout: 'right',
      edgeOpen: false,
      onSelect: vi.fn(),
      getStatus: () => 'idle',
      teamWorkers,
      pendingGates,
      onTeamAction: (action, payload) => actionsCalled.push({ action, payload }),
    });

    expect(host.querySelectorAll('.seam-wing-group.is-team-group')).toHaveLength(1);
    expect(host.querySelectorAll('.seam-wing-gap-rule')).toHaveLength(1);
    expect(host.querySelectorAll('.seam-wing-group.is-pane-group')).toHaveLength(1);
    expect(host.querySelectorAll('.seam-wing-card.is-team')).toHaveLength(2);
    expect(host.querySelectorAll('.seam-wing-tail-text').length).toBeGreaterThanOrEqual(3);

    host.querySelector('.seam-wing-card.is-team[data-worker-id="d1"] .am-btn').click();
    host.querySelector('.seam-wing-card.is-team[data-worker-id="d2"] .am-btn').click();
    expect(actionsCalled[0].action).toBe('approve');
    expect(actionsCalled[1].action).toBe('resolve-gate');

    const wpState = { zoom: 1, panX: 0, panY: 0, positions: new Map() };
    renderWorkplaneView({
      doc,
      host,
      entries: [active, bg],
      activePaneId: '%1',
      workplaneState: wpState,
      getStatus: () => 'idle',
      onZoomPane: vi.fn(),
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
      teamWorkers,
      pendingGates,
      onTeamAction: (action, payload) => actionsCalled.push({ action, payload }),
    });

    const svg = host.querySelector('svg.seam-wp-edges');
    expect(svg).not.toBeNull();
    expect(svg.querySelectorAll('.seam-wp-edge.is-attention')).toHaveLength(2);
    expect(host.querySelectorAll('.seam-wp-sheet.is-team-worker')).toHaveLength(2);

    dom.window.close();
  });
});

describe('StageGroup unlimited spatial splits & multi-scene cards', () => {
  it('renders noise-free 6-scenario cards and updates cockpit/deck in place on pane-summary push', async () => {
    const f = createSessionFixture();
    f.win.open = vi.fn();
    f.win.AgentStatus = {
      getPane: (_srv, paneId) => (paneId === '%2'
        ? { status: 'working', agentType: 'claude', model: 'claude-opus-4-6', updatedAt: Date.now() }
        : paneId === '%4'
          ? { status: 'failed', agentType: 'codex', model: 'gpt-5.4', reason: 'Vitest exited with code 1', updatedAt: Date.now() }
          : null),
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 40, height: 36, title: 'Main', command: 'zsh', cwd: '/repo' },
          { id: '%2', index: 1, active: false, width: 40, height: 36, title: 'Claude Agent', command: 'claude', cwd: '/repo' },
          { id: '%3', index: 2, active: false, width: 40, height: 36, title: 'Dev Server', command: 'node', cwd: '/repo/web' },
          { id: '%4', index: 3, active: false, width: 40, height: 36, title: 'Codex Runner', command: 'codex', cwd: '/repo' },
          { id: '%5', index: 4, active: false, width: 40, height: 36, title: 'Idle Shell', command: 'zsh', cwd: '/repo' },
        ],
        tree: { type: 'pane', paneId: '%1' },
      }) });

      session.setStageMode('cockpit');
      const stageBefore = f.host.querySelector('.seam-cockpit-stage .seam-pane');
      expect(stageBefore?.dataset.paneId).toBe('%1');

      socket.onmessage({ data: JSON.stringify({
        type: 'pane-summary',
        summaries: {
          '%2': { text: '◆ WORK [AUTO] / Orchestrator (Neon)\nRunning migration tests', kindHint: 'output', updatedAt: Date.now() },
          '%3': { text: 'Local: http://localhost:5173/app\nVITE ready in 180 ms', kindHint: 'server', url: 'http://localhost:5173/app', updatedAt: Date.now() },
          '%4': { text: '⠋ ⠙\nTypeError: broken hook', kindHint: 'error', updatedAt: Date.now() },
          '%5': { text: '● READY [AUTO]\n❯', kindHint: 'empty', updatedAt: Date.now() },
        },
      }) });

      // Active stage pane DOM must stay identical without re-mounting
      expect(f.host.querySelector('.seam-cockpit-stage .seam-pane')).toBe(stageBefore);

      const wingText = f.host.querySelector('.seam-cockpit-wing')?.textContent || '';
      expect(wingText).not.toContain('WORK [AUTO]');
      expect(wingText).not.toContain('READY [AUTO]');
      expect(wingText).not.toContain('Orchestrator');
      expect(wingText).toContain('Running migration tests');

      const idleCard = f.host.querySelector('.seam-wing-card[data-pane-id="%5"]');
      expect(idleCard?.classList.contains('is-compact')).toBe(true);

      const urlBtn = f.host.querySelector('.seam-wing-card[data-pane-id="%3"] .seam-wing-url-btn');
      expect(urlBtn).not.toBeNull();
      urlBtn.click();
      expect(f.win.open).toHaveBeenCalledWith('http://localhost:5173/app', '_blank', 'noopener,noreferrer');

      session.setStageMode('deck');
      const deckText = f.host.querySelector('.seam-deck-stage')?.textContent || '';
      expect(deckText).not.toContain('WORK [AUTO]');
      expect(deckText).toContain('http://localhost:5173/app');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('supports unlimited StageGroup splits (>4), auto unzoom/re-zoom, empty-wing mode retention, [↘] unstage, dblclick solo, divider drag, and 5-zone drop', async () => {
    const f = createSessionFixture();
    const persisted = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onStageViewChange: (st, meta) => { if (meta?.persist) persisted.push(st); },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 140, windowRows: 42, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 140,
        windowRows: 42,
        zoomed: false,
        activePaneId: '%1',
        panes: [1, 2, 3, 4, 5].map((n) => ({
          id: '%' + n, index: n - 1, active: n === 1, width: 28, height: 42, title: 'Pane ' + n, command: 'zsh', cwd: '/repo',
        })),
        tree: { type: 'pane', paneId: '%1' },
      }) });
      for (const n of [1, 2, 3, 4, 5]) {
        socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%' + n, seq: 0, cols: 28, rows: 42, text: 'pane-' + n }) });
      }
      expect(session.status).toBe('live');

      session.setStageMode('cockpit');
      expect(session.zoomed).toBe(true);
      expect(session.panes.get('%1').unstageBtn.hidden).toBe(true);

      // Pull all remaining panes into Z=0 stage (>4 total panes -> unlimited!)
      socket.sent.length = 0;
      expect(session.splitPaneIntoStage('%2', 'right')).toBe(true);
      expect(session.zoomed).toBe(false);
      expect(socket.sent.some((m) => m.type === 'zoom-pane' && m.zoomed === false)).toBe(true);
      expect(socket.sent).toContainEqual({ type: 'pane-focus', paneId: '%2', visiblePaneIds: ['%1', '%2'] });
      expect(session.panes.get('%1').unstageBtn.hidden).toBe(false);
      expect(session.panes.get('%2').unstageBtn.hidden).toBe(false);

      expect(session.splitPaneIntoStage('%3', 'bottom', '%2')).toBe(true);
      expect(session.splitPaneIntoStage('%4', 'bottom', '%1')).toBe(true);
      expect(session.splitPaneIntoStage('%5', 'right', '%4')).toBe(true);

      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(5);
      // Empty wing hidden while preserving stageMode === 'cockpit' (3A)
      expect(f.host.querySelector('.seam-cockpit-wing')).toBeNull();
      expect(session.stageMode).toBe('cockpit');

      // Multi-pane StageGroup preserved when switching to deck (3A)
      session.setStageMode('deck');
      expect(f.host.querySelectorAll('.seam-deck-front .seam-pane')).toHaveLength(5);
      expect(f.host.querySelectorAll('.seam-deck-back')).toHaveLength(0);
      expect(session.stageMode).toBe('deck');

      // Switching back to cockpit keeps all 5 staged panes, and clicking pane #2 only switches focus
      session.setStageMode('cockpit');
      expect(session.selectPane('%2')).toBe(true);
      expect(session.activePaneId).toBe('%2');
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(5);

      // Divider dblclick equalizes and drag updates ratios cleanly
      const stageDivider = f.host.querySelector('.seam-stage-divider.is-v');
      expect(stageDivider).not.toBeNull();
      const leftBranch = stageDivider.previousElementSibling;
      const rightBranch = stageDivider.nextElementSibling;
      leftBranch.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 400 });
      rightBranch.getBoundingClientRect = () => ({ left: 308, top: 0, width: 300, height: 400 });
      stageDivider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 300, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 390, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { clientX: 390, clientY: 100, bubbles: true }));
      expect(parseFloat(leftBranch.style.flex)).toBeGreaterThan(0.5);
      stageDivider.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
      expect(parseFloat(leftBranch.style.flex)).toBeCloseTo(0.5, 2);

      // [↘] Unstage pane #5 -> returns to wing!
      session.panes.get('%5').unstageBtn.click();
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(4);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%5"]')).not.toBeNull();

      // 5-zone drop center replaces/swaps on stage; left/top splits in
      expect(session.handleStageDrop({ sourcePaneId: '%5', targetPaneId: '%4', zone: 'center' })).toBe(true);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%4"]')).not.toBeNull();
      expect(f.host.querySelector('.seam-cockpit-stage .seam-pane[data-pane-id="%5"]')).not.toBeNull();

      // Rail double-click no longer silently dissolves the group; explicit soloStagePane collapses & re-zooms
      socket.sent.length = 0;
      const pane2Rail = session.panes.get('%2').el.querySelector('.seam-rail');
      pane2Rail.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(4);
      expect(session.soloStagePane('%2')).toBe(true);
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(1);
      expect(session.activePaneId).toBe('%2');
      expect(session.zoomed).toBe(true);
      expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%2', zoomed: true });
      expect(session.panes.get('%2').unstageBtn.hidden).toBe(true);
      expect(persisted.at(-1).stageGroup).toEqual({ type: 'pane', paneId: '%2' });
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('integrates #5 Team Dock workers in cockpit both, deck, deduplicates joined worker panes, handles team-split-intent, and persists stageGroup in model store', async () => {
    const f = createSessionFixture();
    const workers = [
      { id: 'w1', name: 'backend', parent_pane_id: '%1', pane_id: '%2', worktree_path: '/wt/be', state: 'running', place_mode: 'split-right', checkpoint_text: 'Writing API' },
      { id: 'w2', name: 'qa-bot', parent_pane_id: '%1', pane_id: '', worktree_path: '/wt/qa', state: 'running', unread_attention: 1, checkpoint_text: 'Waiting approval' },
    ];
    f.win.AnymuxTeamDock = {
      getSnapshot: () => ({ workers, gates: [] }),
      getSnapshotForPane: (paneId) => (paneId === '%1' ? { workers, gates: [] } : { workers: [], gates: [] }),
      performAction: vi.fn(),
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 60, height: 36, title: 'Coord', command: 'claude', cwd: '/repo' },
          { id: '%3', index: 1, active: false, width: 60, height: 36, title: 'Tests', command: 'zsh', cwd: '/repo' },
        ],
        tree: { type: 'pane', paneId: '%1' },
      }) });

      session.setStageMode('cockpit');
      session.setCockpitLayout('both');
      // Both mode shows pane cards and team cards without throwing
      expect(f.host.querySelectorAll('.seam-cockpit-wing')).toHaveLength(2);
      expect(f.host.querySelectorAll('.seam-wing-card.is-team')).toHaveLength(2);

      // Deck mode also displays teamWorkers
      session.setStageMode('deck');
      expect(f.host.querySelectorAll('.seam-deck-back[data-worker-id]')).toHaveLength(2);

      // Emitting anymux:team-split-intent when worker w1 (%2) joins inserts %2 into StageGroup and removes duplicate wing card
      f.win.dispatchEvent(new f.win.CustomEvent('anymux:team-split-intent', {
        detail: { workerId: 'w1', paneId: '%2', direction: 'right', targetPaneId: '%1' },
      }));
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%2',
        panes: [
          { id: '%1', index: 0, active: false, width: 60, height: 36, title: 'Coord', command: 'claude', cwd: '/repo' },
          { id: '%2', index: 1, active: true, width: 60, height: 18, title: 'backend', command: 'codex', cwd: '/wt/be' },
          { id: '%3', index: 2, active: false, width: 60, height: 18, title: 'Tests', command: 'zsh', cwd: '/repo' },
        ],
        tree: { type: 'pane', paneId: '%2' },
      }) });
      session.setStageMode('cockpit');
      // Verify %1+%2 on stage excludes w1 (%2) from right wing (only w2 remains in team group + %3 in pane group)
      session.splitPaneIntoStage('%1', 'left', '%2');
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(2);
      expect(f.host.querySelectorAll('.seam-wing-card.is-team')).toHaveLength(1);
      expect(f.host.querySelector('.seam-wing-card.is-team[data-worker-id="w1"]')).toBeNull();

      // ViewStore cleanStageView preserves stageGroup round-trip
      const storeDom = new JSDOM('<!doctype html><html></html>', { url: 'https://panel.test' });
      const store = createViewStore(storeDom.window.localStorage, 'sg-persist');
      const view = store.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1' });
      const nested = { type: 'split', dir: 'row', ratios: [0.4, 0.6], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] };
      store.update(view.id, (v) => {
        v.stageView = { mode: 'cockpit', cockpitLayout: 'right', ribbonWidthPct: 68, stageGroup: nested };
      });
      expect(store.get(view.id).stageView.stageGroup).toEqual(nested);
      storeDom.window.close();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('sends sync-stage-panes after pane-focus on stage splits, updates on divider drag, never sends tile resize-window, and restores tile on exit', async () => {
    const f = createSessionFixture({ width: 1200, height: 760 });
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 59, height: 17, title: 'Agy 1', command: 'agy', cwd: '/repo' },
          { id: '%2', index: 1, active: false, width: 60, height: 17, title: 'Agy 2', command: 'agy', cwd: '/repo' },
          { id: '%3', index: 2, active: false, width: 120, height: 18, title: 'Logs', command: 'zsh', cwd: '/repo' },
        ],
        tree: {
          type: 'split', dir: 'col', width: 120, height: 36, x: 0, y: 0,
          children: [
            { type: 'split', dir: 'row', width: 120, height: 17, x: 0, y: 0, children: [{ type: 'pane', paneId: '%1', width: 59, height: 17, x: 0, y: 0 }, { type: 'pane', paneId: '%2', width: 60, height: 17, x: 60, y: 0 }] },
            { type: 'pane', paneId: '%3', width: 120, height: 18, x: 0, y: 18 },
          ],
        },
      }) });
      for (const id of ['%1', '%2', '%3']) {
        socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 0, cols: 59, rows: 17, text: id }) });
      }
      // Provide realistic CSS box dimensions for pane bodies + measured cell metrics
      const paneBoxes = {
        '%1': { w: 500, h: 660 },
        '%2': { w: 500, h: 660 },
        '%3': { w: 1180, h: 360 },
      };
      for (const [pid, box] of Object.entries(paneBoxes)) {
        const body = session.panes.get(pid).body;
        Object.defineProperties(body, {
          clientWidth: { configurable: true, get: () => box.w },
          clientHeight: { configurable: true, get: () => box.h },
        });
      }
      session._hasMeasuredCellMetrics = () => true;
      session._cellMetrics = () => ({ width: 8, height: 16 });

      session.setStageMode('cockpit');
      socket.sent.length = 0;

      // Split %2 into cockpit right -> pane-focus arrives BEFORE sync-stage-panes (no resize-window, no premature zoom-pane)
      expect(session.splitPaneIntoStage('%2', 'right')).toBe(true);
      await new Promise(r => setTimeout(r, 60));

      const focusIdx = socket.sent.findIndex(m => m.type === 'pane-focus' && Array.isArray(m.visiblePaneIds) && m.visiblePaneIds.includes('%2'));
      const stageSyncIdx = socket.sent.findIndex(m => m.type === 'sync-stage-panes');
      expect(focusIdx).toBeGreaterThanOrEqual(0);
      expect(stageSyncIdx).toBeGreaterThan(focusIdx);
      expect(socket.sent.some(m => m.type === 'resize-window')).toBe(false);
      expect(socket.sent.some(m => m.type === 'zoom-pane' && m.zoomed === false)).toBe(false);
      expect(socket.sent[stageSyncIdx].panes).toHaveLength(2);
      expect(socket.sent[stageSyncIdx].panes[0].rows).toBeGreaterThan(30);

      // Update divider boxes & drag divider -> sends updated sync-stage-panes targets
      paneBoxes['%1'].w = 640;
      paneBoxes['%2'].w = 360;
      const div = f.host.querySelector('.seam-stage-divider.is-v');
      div.previousElementSibling.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 660 });
      div.nextElementSibling.getBoundingClientRect = () => ({ left: 508, top: 0, width: 500, height: 660 });
      socket.sent.length = 0;
      div.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 640, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { clientX: 640, clientY: 100, bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      const resizedSync = socket.sent.filter(m => m.type === 'sync-stage-panes').at(-1);
      expect(resizedSync?.panes?.[0]?.cols).toBeGreaterThan(resizedSync?.panes?.[1]?.cols);

      // Exiting back to tile sends sync-stage-panes { panes: null, restoreTile }
      socket.sent.length = 0;
      session.setStageMode('tile');
      const restoreMsg = socket.sent.find(m => m.type === 'sync-stage-panes' && m.panes === null);
      expect(restoreMsg).toBeTruthy();
      expect(restoreMsg.restoreTile).toEqual({ cols: 120, rows: 36 });
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('preserves spatial stageMode across parked unzoom, reconnects, and soloClient re-acquisition without reverting to tile', async () => {
    const f = createSessionFixture();
    const persisted = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      hasSavedStageView: true,
      onStageViewChange: (st, meta) => { if (meta?.persist) persisted.push(st.mode); },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      hydrateThreePanes(socket, { zoomed: false, activePaneId: '%1' });
      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);

      // Parked background session receives external zoomed:false -> keeps cockpit, no zoom-pane sent, no 'tile' persisted
      session.setParked(true);
      socket.sent.length = 0;
      emitLayout(socket, { zoomed: false, activePaneId: '%1' });
      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(false);
      expect(persisted).not.toContain('tile');
      expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

      // Returning to foreground re-zooms cleanly in cockpit
      session.setParked(false);
      expect(session.zoomed).toBe(true);
      expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%1', zoomed: true });

      // Simulate reconnect (ws dropped -> new socket connects with zoomed:false): resets zoomed state & re-zooms without reverting to tile
      session._connect();
      const socket2 = f.sockets.at(-1);
      expect(session.zoomed).toBe(false);
      socket2.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      hydrateThreePanes(socket2, { zoomed: false, activePaneId: '%1' });
      expect(session.stageMode).toBe('cockpit');
      expect(session.zoomed).toBe(true);
      expect(socket2.sent).toContainEqual({ type: 'zoom-pane', paneId: '%1', zoomed: true });

      // soloClient: false -> true when in stage split immediately triggers sync-stage-panes
      for (const pid of ['%1', '%2']) {
        const body = session.panes.get(pid).body;
        Object.defineProperties(body, {
          clientWidth: { configurable: true, get: () => 500 },
          clientHeight: { configurable: true, get: () => 660 },
        });
      }
      session._hasMeasuredCellMetrics = () => true;
      session._cellMetrics = () => ({ width: 8, height: 16 });
      session.splitPaneIntoStage('%2', 'right');
      await new Promise((r) => setTimeout(r, 60));
      emitLayout(socket2, { zoomed: false, activePaneId: '%2' });
      socket2.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'observer', inputAllowed: false, soloClient: false, stageLayout: true,
      }) });
      emitLayout(socket2, { zoomed: false, activePaneId: '%2' });
      socket2.sent.length = 0;
      socket2.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      expect(socket2.sent.some((m) => m.type === 'sync-stage-panes' && Array.isArray(m.panes))).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('hydrates missing local stageView from server disk, persists updates via PUT, cold-migrates local stageView, and isolates concurrent overrides', async () => {
    const dom = new JSDOM('<main id="host"></main><header id="ms-topbar"><div id="ms-top-actions"></div></header>', { url: 'https://panel.test/' });
    const win = dom.window;
    const remoteWindows = {
      '@1': {
        mode: 'cockpit',
        cockpitLayout: 'left',
        ribbonWidthPct: 82,
        stageGroup: { type: 'pane', paneId: '%2' },
      },
    };
    const putCalls = [];
    win.PanelSlots = { hasPlugin: () => true };
    win.AppShell = {
      health: () => ({ capabilities: { windowStream: { available: true, protocol: 1 }, stageViews: { available: true, version: 1 } } }),
      workspace: () => ({
        instanceId: '42:123',
        sessions: [{
          id: '$1',
          name: 'Work',
          windows: [
            { id: '@1', index: 0, name: 'W1' },
            { id: '@2', index: 1, name: 'W2' },
            { id: '@3', index: 2, name: 'W3' },
          ],
        }],
      }),
    };
    win.Api = {
      nodeUrl: (s, p) => '/n/' + s + p,
      workspaceUrl: (s, p) => '/n/' + s + '/api/workspace' + p,
      get: vi.fn(async (url) => {
        if (url.includes('/api/workbench/stage-views')) return { version: 1, instanceId: '42:123', windows: { ...remoteWindows } };
        return { available: true, protocol: 1 };
      }),
      put: vi.fn(async (url, body) => {
        putCalls.push({ url, body });
        const match = /\/stage-views\/([^/?]+)/.exec(url);
        if (match) remoteWindows[decodeURIComponent(match[1])] = body;
        return { changed: true, window: body };
      }),
      post: vi.fn(),
    };
    win.MobileUI = { isMobile: () => false };

    const constructed = [];
    class FakeSession {
      constructor(_global, opts) {
        this.opts = opts;
        this.target = opts.target;
        this.status = 'live';
        this.disposed = false;
        this.mode = opts.stageMode || 'tile';
        this.cockpitLayout = opts.cockpitLayout || 'right';
        this.ribbonWidthPct = opts.ribbonWidthPct || 68;
        this.stageGroup = opts.stageGroup || null;
        this.appliedPrefs = [];
        this.ready = Promise.resolve();
        constructed.push(this);
      }
      getStageViewState() {
        return { mode: this.mode, cockpitLayout: this.cockpitLayout, ribbonWidthPct: this.ribbonWidthPct, stageGroup: this.stageGroup, paneCount: 2, activePaneId: '%1', panes: [] };
      }
      applyStageViewPrefs(prefs) {
        this.appliedPrefs.push(prefs);
        if (prefs?.mode) this.mode = prefs.mode;
        if (prefs?.cockpitLayout) this.cockpitLayout = prefs.cockpitLayout;
        if (prefs?.ribbonWidthPct) this.ribbonWidthPct = prefs.ribbonWidthPct;
        if (prefs?.stageGroup) this.stageGroup = prefs.stageGroup;
      }
      fit() {}
      focus() {}
      setParked() {}
      dispose() { this.disposed = true; }
    }

    const wb1 = createWorkbench(win, { Session: FakeSession, storageScope: 'server-sync-a' });
    const host = win.document.getElementById('host');
    const v1 = await wb1.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', title: 'W1' });
    await wb1.render('dev', v1.id, { container: host });
    await new Promise((r) => setTimeout(r, 20));

    // Hydrates missing local stageView from server
    expect(constructed[0].appliedPrefs).toHaveLength(1);
    expect(constructed[0].mode).toBe('cockpit');
    expect(constructed[0].cockpitLayout).toBe('left');
    expect(wb1.get(v1.id).stageView).toMatchObject({ mode: 'cockpit', cockpitLayout: 'left', ribbonWidthPct: 82 });

    // Local change persists via debounced PUT
    constructed[0].mode = 'deck';
    constructed[0].opts.onStageViewChange(constructed[0].getStageViewState(), { persist: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(putCalls.some((c) => c.url.includes('/api/workbench/stage-views/%401') && c.body.mode === 'deck')).toBe(true);

    // Local has stageView while server lacks @2 -> cold-migrates to server
    const store2 = createViewStore(win.localStorage, 'server-sync-b');
    const v2 = store2.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', title: 'W2' });
    store2.update(v2.id, (saved) => { saved.stageView = { mode: 'ribbon', cockpitLayout: 'right', ribbonWidthPct: 55 }; });
    const wb2 = createWorkbench(win, { Session: FakeSession, storageScope: 'server-sync-b' });
    await wb2.render('dev', v2.id, { container: host });
    await new Promise((r) => setTimeout(r, 200));
    expect(putCalls.some((c) => c.url.includes('/api/workbench/stage-views/%402') && c.body.mode === 'ribbon')).toBe(true);

    // Local already has stageView AND server has different entry for @1 -> keep local (per-client isolation)
    const v1Local = store2.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', title: 'W1' });
    store2.update(v1Local.id, (saved) => { saved.stageView = { mode: 'workplane', cockpitLayout: 'right', ribbonWidthPct: 68 }; });
    await wb2.render('dev', v1Local.id, { container: host });
    await new Promise((r) => setTimeout(r, 20));
    expect(constructed.at(-1).appliedPrefs).toHaveLength(0);
    expect(constructed.at(-1).mode).toBe('workplane');

    wb1.unmount();
    wb2.unmount();
    dom.window.close();
  });
});

describe('Spatial Pane Groups (Option A + Scheme 1)', () => {
  it('enforces mutual exclusion, computes 24x16 minimap rects, and serializes stageGroups cleanly', () => {
    const g1Root = {
      type: 'split', dir: 'row', ratios: [0.6, 0.4],
      children: [
        { type: 'split', dir: 'col', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%4' }] },
        { type: 'pane', paneId: '%3' },
      ],
    };
    const rects = computeStageLayoutRects(g1Root);
    expect(rects).toHaveLength(3);
    expect(rects[0].x).toBeCloseTo(0.75, 2);
    expect(rects[2].x).toBeGreaterThan(rects[0].x + rects[0].width);

    let groups = [];
    const r1 = upsertStageGroup(groups, { id: 'g1', root: g1Root, activePaneId: '%4' });
    groups = r1.groups;
    expect(groups).toHaveLength(1);
    expect(groups[0].activePaneId).toBe('%4');

    // Moving %4 into g2 removes %4 from g1 cleanly
    const g2Root = { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%2' }, { type: 'pane', paneId: '%4' }] };
    const r2 = upsertStageGroup(groups, { id: 'g2', root: g2Root, activePaneId: '%2' });
    groups = r2.groups;
    expect(groups).toHaveLength(2);
    expect(groups[0].root).toEqual({ type: 'split', dir: 'row', ratios: [0.6, 0.4], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%3' }] });

    // Removing %2 from g2 dissolves g2 (<2 leaves)
    groups = removePaneFromStageGroups(groups, '%2');
    expect(groups.map((g) => g.id)).toEqual(['g1']);

    // preferGroupId wins on corrupted duplicate imports
    const dupes = [
      { id: 'bg', root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] } },
      { id: 'active', root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%3' }] } },
    ];
    const pruned = pruneStageGroups(dupes, new Set(['%1', '%2', '%3']), { preferGroupId: 'active' });
    expect(pruned.map((g) => g.id)).toEqual(['active']);

    const roundTrip = deserializeStageGroups(JSON.stringify(serializeStageGroups(pruned)));
    expect(roundTrip).toEqual(pruned);
  });

  it('supports whole-group switching, Scheme 1 minimap/member clicks, inline subagent approval, dissolve, [↘] unstage, and legacy migration', async () => {
    const f = createSessionFixture({ width: 1200, height: 760 });
    const performAction = vi.fn().mockResolvedValue(true);
    let workers = [
      { id: 'w-bg', name: 'worker-auth', parent_pane_id: '%1', pane_id: '', worktree_path: '/repo/.worktrees/wt-auth', state: 'running', unread_attention: 1, checkpoint_text: 'Need approval for vitest' },
      { id: 'w-bg2', name: 'worker-docs', parent_pane_id: '%5', pane_id: '', worktree_path: '/repo/.worktrees/wt-docs', state: 'running', checkpoint_text: 'Writing README' },
    ];
    f.win.AnymuxTeamDock = {
      getSnapshot: () => ({ workers, gates: [] }),
      getSnapshotForPane: (paneId) => ({ workers: workers.filter((w) => w.parent_pane_id === paneId), gates: [] }),
      performAction,
    };
    const persisted = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onStageViewChange: (st, meta) => { if (meta?.persist) persisted.push(st); },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%1',
        panes: [1, 2, 3, 4, 5].map((n) => ({
          id: '%' + n, index: n - 1, active: n === 1, width: 24, height: 36, title: 'Pane ' + n, command: n === 1 ? 'agy' : 'zsh', cwd: '/repo',
        })),
        tree: { type: 'pane', paneId: '%1' },
      }) });
      for (const n of [1, 2, 3, 4, 5]) {
        socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%' + n, seq: 0, cols: 24, rows: 36, text: 'pane-' + n }) });
        const body = session.panes.get('%' + n).body;
        Object.defineProperties(body, {
          clientWidth: { configurable: true, get: () => 500 },
          clientHeight: { configurable: true, get: () => 660 },
        });
      }
      session._hasMeasuredCellMetrics = () => true;
      session._cellMetrics = () => ({ width: 8, height: 16 });

      // Build Group 1 (%1 + %2) and custom-drag divider so ratio persists
      session.setStageMode('cockpit');
      session.splitPaneIntoStage('%2', 'right');
      const div = f.host.querySelector('.seam-stage-divider.is-v');
      div.previousElementSibling.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 660 });
      div.nextElementSibling.getBoundingClientRect = () => ({ left: 508, top: 0, width: 500, height: 660 });
      div.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 600, clientY: 100, bubbles: true }));
      f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { clientX: 600, clientY: 100, bubbles: true }));
      const g1Id = session.activeStageGroupId;
      expect(g1Id).toBeTruthy();

      // Switch to outside solo pane %3 -> Group 1 folds into a Scheme 1 Group Card (%1 + worker-auth + %2 = 3 members)
      socket.sent.length = 0;
      session.selectPane('%3');
      expect(session.zoomed).toBe(true);
      expect(session.activeStageGroupId).toBeNull();
      const g1Card = f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${g1Id}"]`);
      expect(g1Card).not.toBeNull();
      expect(g1Card.querySelector('.seam-group-minimap rect')).not.toBeNull();
      expect(g1Card.querySelector('.seam-group-count')?.textContent).toBe('3');

      // %5 with background subagent worker-docs renders as implicit team group card with split actions intact
      const implicitCard = f.host.querySelector('.seam-wing-card.is-pane-group.is-implicit-group[data-group-id="team:%5"]');
      expect(implicitCard).not.toBeNull();
      expect(implicitCard.querySelector('[data-wing-action="split-right"]')).not.toBeNull();

      // Primary attention target worker-auth is promoted to bottom action block (no duplicate inline button in member row)
      expect(g1Card.querySelector('.seam-group-member-row[data-worker-id="w-bg"] .am-btn')).toBeNull();
      expect(g1Card.querySelector('.seam-wing-attn-owner')?.textContent).toBe('worker-auth');
      const g1ApproveBtn = g1Card.querySelector('.seam-wing-actions .am-btn.is-primary');
      expect(g1ApproveBtn?.textContent).toBe('允许');
      g1ApproveBtn.click();
      expect(performAction).toHaveBeenCalledWith('approve', expect.objectContaining({ worker: expect.objectContaining({ id: 'w-bg' }), allow: true }));
      expect(session.activePaneId).toBe('%3');

      // Split %4 into %3 -> creates Group 2 (%3 + %4)
      session.splitPaneIntoStage('%4', 'right');
      const g2Id = session.activeStageGroupId;
      expect(g2Id).toBeTruthy();
      expect(g2Id).not.toBe(g1Id);

      // Click Group 1's %1 member row -> reopens Group 1 WHOLE (%1 + %2), focuses %1, preserves dragged ratio, folds Group 2 into wing!
      socket.sent.length = 0;
      const g1Member1 = f.host.querySelector(`.seam-wing-card[data-group-id="${g1Id}"] .seam-group-member-row[data-pane-id="%1"]`);
      g1Member1.click();
      expect(session.activeStageGroupId).toBe(g1Id);
      expect(session.activePaneId).toBe('%1');
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(2);
      expect(parseFloat(f.host.querySelector('.seam-stage-divider.is-v').previousElementSibling.style.flex)).toBeGreaterThan(0.55);
      expect(f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${g2Id}"]`)).not.toBeNull();
      await new Promise((r) => setTimeout(r, 60));
      expect(socket.sent.some((m) => m.type === 'sync-stage-panes' && Array.isArray(m.panes) && m.panes.length === 2)).toBe(true);

      // Deck back cards include Group 2 spine, Edge mode includes group segment
      session.setStageMode('deck');
      expect(f.host.querySelector(`.seam-deck-back.is-pane-group[data-group-id="${g2Id}"]`)).not.toBeNull();
      session.setStageMode('cockpit');
      session.setCockpitLayout('edge');
      expect(f.host.querySelector(`.seam-edge-seg[data-group-id="${g2Id}"]`)).not.toBeNull();
      session.setCockpitLayout('both');
      expect(f.host.querySelectorAll('.seam-cockpit-wing')).toHaveLength(2);
      session.setCockpitLayout('right');

      // Clicking background subagent row inside Group 1's own background card calls join after opening parent group
      session.selectPane('%3');
      performAction.mockClear();
      const subRow = f.host.querySelector(`.seam-wing-card[data-group-id="${g1Id}"] .seam-group-member-row[data-worker-id="w-bg"]`);
      subRow.click();
      expect(session.activeStageGroupId).toBe(g1Id);
      expect(performAction).toHaveBeenCalledWith('join', expect.objectContaining({
        worker: expect.objectContaining({ id: 'w-bg' }),
        targetPaneId: '%1',
      }));

      // Dissolve background Group 2 via card [解散] button -> keeps active stage DOM intact and returns %3 & %4 as single cards
      const stagePaneBeforeDissolve = f.host.querySelector('.seam-cockpit-stage .seam-pane[data-pane-id="%1"]');
      const dissolveBtn = f.host.querySelector(`.seam-wing-card[data-group-id="${g2Id}"] [data-wing-action="dissolve"]`);
      dissolveBtn.click();
      expect(f.host.querySelector('.seam-cockpit-stage .seam-pane[data-pane-id="%1"]')).toBe(stagePaneBeforeDissolve);
      expect(f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${g2Id}"]`)).toBeNull();
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%3"]')).not.toBeNull();

      // Switch to tile then back to cockpit -> Group 1 still restores cleanly by activePaneId!
      session.setStageMode('tile');
      expect(session.stageMode).toBe('tile');
      session.setStageMode('cockpit');
      expect(session.activeStageGroupId).toBe(g1Id);
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(2);

      // Unstage %2 -> exits Group 1 cleanly, Group 1 dissolves, single pane %1 zooms
      session.unstagePane('%2');
      expect(session.activeStageGroupId).toBeNull();
      expect(session.zoomed).toBe(true);
      expect(session.stageGroups).toHaveLength(0);

      // Test createViewStore round-trip + legacy stageGroup migration
      const storeDom = new JSDOM('<!doctype html><html></html>', { url: 'https://panel.test' });
      const store = createViewStore(storeDom.window.localStorage, 'pg-persist');
      const view = store.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1' });
      store.update(view.id, (v) => {
        v.stageView = {
          mode: 'cockpit', cockpitLayout: 'right', ribbonWidthPct: 68,
          stageGroups: [{ id: 'g-saved', activePaneId: '%1', root: { type: 'split', dir: 'row', ratios: [0.4, 0.6], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] } }],
          activeStageGroupId: 'g-saved',
        };
      });
      const reloaded = store.get(view.id);
      expect(reloaded.stageView.activeStageGroupId).toBe('g-saved');
      expect(reloaded.stageView.stageGroups).toHaveLength(1);
      storeDom.window.close();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('auto-breaks joined subagents when exiting/dissolving/center-replacing their parent pane and sorts mixed group+pane cards uniformly', async () => {
    const f = createSessionFixture({ width: 1200, height: 760 });
    const performAction = vi.fn().mockResolvedValue(true);
    const workers = [
      { id: 'w-joined', name: 'sub-worker', parent_pane_id: '%1', pane_id: '%3', worktree_path: '/wt/sub', state: 'running', place_mode: 'split-right', checkpoint_text: 'Editing code' },
    ];
    f.win.AnymuxTeamDock = {
      getSnapshot: () => ({ workers, gates: [] }),
      getSnapshotForPane: (paneId) => ({ workers: workers.filter((w) => w.parent_pane_id === paneId), gates: [] }),
      performAction,
    };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      stageGroup: {
        type: 'split', dir: 'row', ratios: [0.5, 0.5],
        children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }],
      },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, soloClient: true, stageLayout: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: false,
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 40, height: 36, title: 'Coord', command: 'agy', cwd: '/repo' },
          { id: '%2', index: 1, active: false, width: 40, height: 36, title: 'Tests', command: 'zsh', cwd: '/repo' },
          { id: '%3', index: 2, active: false, width: 40, height: 36, title: 'sub-worker', command: 'codex', cwd: '/wt/sub' },
          { id: '%4', index: 3, active: false, width: 40, height: 36, title: 'Shell', command: 'zsh', cwd: '/repo' },
        ],
        tree: { type: 'pane', paneId: '%1' },
      }) });

      // Legacy 2+ pane stageGroup migrated automatically into stageGroups!
      expect(session.stageGroups).toHaveLength(1);
      expect(session.activeStageGroupId).toBeTruthy();

      // Join %3 (sub-worker) to make 3-pane [%1, %2, %3]
      expect(session.splitPaneIntoStage('%3', 'right', '%1')).toBe(true);
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(3);

      // Unstaging parent %1 also auto-breaks its joined child %3 back to background
      expect(session.unstagePane('%1')).toBe(true);
      expect(performAction).toHaveBeenCalledWith('break', expect.objectContaining({ worker: expect.objectContaining({ id: 'w-joined' }) }));
      expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(1);
      expect(session.activePaneId).toBe('%2');

      // Re-join %3 alongside %2 and center-drop %4 over %3 -> calls break on %3
      performAction.mockClear();
      session.splitPaneIntoStage('%3', 'right', '%2');
      expect(session.handleStageDrop({ sourcePaneId: '%4', targetPaneId: '%3', zone: 'center' })).toBe(true);
      expect(performAction).toHaveBeenCalledWith('break', expect.objectContaining({ worker: expect.objectContaining({ id: 'w-joined' }) }));

      // Verify unified stable order controller mixes group + single pane by status urgency
      const ctrl = createStableOrderController({ settleMs: 3000 });
      const ordered = ctrl.sort([
        { orderKey: 'group:g-idle', minIndex: 0, status: 'idle' },
        { orderKey: 'pane:%9', minIndex: 4, status: 'needs_you' },
      ], (x) => x.status, 1000);
      expect(ordered.map((x) => x.orderKey)).toEqual(['pane:%9', 'group:g-idle']);

      // Verify unparented fallback member never drops orphaned joined leaf
      const orphanModel = buildPaneGroupCardModel({
        groupId: 'g-orphan',
        root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%2' }, { type: 'pane', paneId: '%3' }] },
        workersByPaneId: new Map([['%3', workers[0]]]),
      });
      expect(orphanModel.members.map((m) => m.key)).toEqual(['pane:%2', 'worker:w-joined']);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('keeps Option A add-pane intent alive after a >5s naming prompt and ignores null cancellation', async () => {
    vi.useFakeTimers();
    try {
      let resolveAddPane = null;
      const onAction = vi.fn((action) => {
        if (action === 'add-pane') {
          return new Promise((resolve) => { resolveAddPane = resolve; });
        }
      });
      const f = createSessionFixture();
      const session = new SeamWindowSession(f.win, { container: f.host, target, onAction });
      try {
        await session.ready;
        hydrateThreePanes(f.sockets[0], { zoomed: false, activePaneId: '%1' });
        session.setStageMode('cockpit');
        session.splitPaneIntoStage('%2', 'right', '%1');
        expect(session.stageGroups).toHaveLength(1);
        const origGroupId = session.activeStageGroupId;

        // Trigger + in cockpit -> simulates user spending 8 seconds typing a label
        f.host.querySelector('.seam-wing-add-slot').click();
        await vi.advanceTimersByTimeAsync(8000);
        // Server creates %4 while prompt just confirmed
        f.sockets[0].onmessage({ data: JSON.stringify({
          type: 'layout',
          windowCols: 120,
          windowRows: 36,
          zoomed: false,
          activePaneId: '%2',
          panes: [
            { id: '%1', index: 0, active: false, width: 40, height: 36, command: 'zsh', cwd: '/repo' },
            { id: '%2', index: 1, active: true, width: 40, height: 36, command: 'zsh', cwd: '/repo' },
            { id: '%3', index: 2, active: false, width: 40, height: 36, command: 'zsh', cwd: '/repo' },
            { id: '%4', index: 3, active: false, width: 40, height: 36, command: 'zsh', cwd: '/repo', label: '日志' },
          ],
          tree: { type: 'pane', paneId: '%1' },
        }) });
        resolveAddPane({ id: '%4' });
        await Promise.resolve();
        await Promise.resolve();

        expect(session.activePaneId).toBe('%4');
        expect(session.activeStageGroupId).toBeNull();
        expect(session.stageGroups.some((g) => g.id === origGroupId)).toBe(true);
        expect(f.host.querySelectorAll('.seam-cockpit-stage .seam-pane')).toHaveLength(1);
        expect(f.host.querySelector('.seam-cockpit-stage .seam-pane').dataset.paneId).toBe('%4');

        // Cancelling (null) keeps stage untouched
        f.host.querySelector('.seam-wing-add-slot').click();
        resolveAddPane(null);
        await Promise.resolve();
        expect(session.activePaneId).toBe('%4');
      } finally {
        session.dispose();
        f.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays directional cross-role FLIP choreography, outgoing ghost handover, and skips ghost in nativeMode', () => {
    const dom = new JSDOM('<div id="host"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('host');
    const active = makeMockEntry(doc, '%1', 0, 'one');
    const rail = doc.createElement('header');
    rail.className = 'seam-rail';
    active.el.append(rail);
    const wing = makeMockEntry(doc, '%2', 1, 'two');
    renderCockpitView({ doc, host, activeEntry: active, bgEntries: [wing], cockpitLayout: 'right', getStatus: () => 'idle' });

    const stageEl = host.querySelector('.seam-cockpit-stage');
    const wingEl = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    stageEl.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });
    active.el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });
    wingEl.getBoundingClientRect = () => ({ left: 730, top: 10, width: 240, height: 100 });

    const beforeMap = captureFlipRects(host);
    const ghost = captureOutgoingStageGhost(host);
    expect(ghost).not.toBeNull();
    expect(ghost.ghostEl.querySelector('.seam-rail')).not.toBeNull();
    expect(captureOutgoingStageGhost(host, { nativeMode: true })).toBeNull();

    renderCockpitView({ doc, host, activeEntry: wing, bgEntries: [active], cockpitLayout: 'right', getStatus: () => 'idle' });
    const newStageEl = host.querySelector('.seam-cockpit-stage');
    const newWingEl = host.querySelector('.seam-wing-card[data-pane-id="%1"]');
    wing.el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });
    newWingEl.getBoundingClientRect = () => ({ left: 730, top: 10, width: 240, height: 100 });

    let ghostAnimOnFinish = null;
    ghost.ghostEl.animate = vi.fn((keyframes) => {
      expect(keyframes[1].transform).toContain('translate3d(');
      return {
        set onfinish(fn) { ghostAnimOnFinish = fn; },
        oncancel: null,
      };
    });
    const wingToStageFrames = [];
    wing.el.animate = vi.fn((keyframes) => {
      wingToStageFrames.push(keyframes);
      return { onfinish: null, oncancel: null };
    });
    wing.el.getAnimations = () => [];
    newWingEl.animate = vi.fn(() => ({ onfinish: null, oncancel: null }));
    newWingEl.getAnimations = () => [];

    playFlip(host, beforeMap, { activePaneId: '%2', outgoingGhost: ghost });
    expect(ghost.ghostEl.animate).toHaveBeenCalledTimes(1);
    expect(newStageEl.firstElementChild).toBe(ghost.ghostEl);
    expect(wingToStageFrames[0][0].transform).toContain('translate3d(');
    expect(wingToStageFrames[0][0].transform).toContain('scale(');
    expect(wingToStageFrames[0][0].transform).not.toContain('rotateY(');
    ghostAnimOnFinish?.();
    expect(newStageEl.contains(ghost.ghostEl)).toBe(false);
    dom.window.close();
  });

  it('reuses Cockpit, Deck, Ribbon, and Workplane DOM in place across pane switches with smooth ribbon scroll', () => {
    const dom = new JSDOM('<div id="host"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('host');
    const p1 = makeMockEntry(doc, '%1', 0, 'one');
    const p2 = makeMockEntry(doc, '%2', 1, 'two');
    const p3 = makeMockEntry(doc, '%3', 2, 'three');

    // Cockpit reuses layout & preserves wing scrollTop
    renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2, p3], cockpitLayout: 'right', getStatus: () => 'idle' });
    const cockpitLayout = host.querySelector('.seam-cockpit-layout');
    const wingEl = host.querySelector('.seam-cockpit-wing');
    wingEl.scrollTop = 42;
    renderCockpitView({ doc, host, activeEntry: p2, bgEntries: [p1, p3], cockpitLayout: 'right', getStatus: () => 'idle' });
    expect(host.querySelector('.seam-cockpit-layout')).toBe(cockpitLayout);
    expect(host.querySelector('.seam-cockpit-wing').scrollTop).toBe(42);

    // Deck reuses stage & front card element so CSS top transition runs
    renderDeckView({ doc, host, activeEntry: p1, bgEntries: [p2, p3], viewportWidth: 900, getStatus: () => 'idle' });
    const deckStage = host.querySelector('.seam-deck-stage');
    const deckFront = host.querySelector('.seam-deck-front');
    renderDeckView({ doc, host, activeEntry: p2, bgEntries: [p1, p3], viewportWidth: 900, getStatus: () => 'idle' });
    expect(host.querySelector('.seam-deck-stage')).toBe(deckStage);
    expect(host.querySelector('.seam-deck-front')).toBe(deckFront);

    // Ribbon reuses track & smoothly scrolls on pane focus
    renderRibbonView({ doc, host, entries: [p1, p2, p3], activePaneId: '%1', ribbonWidthPct: 68, nativeMode: false, getStatus: () => 'idle', onSelect: vi.fn() });
    const ribbonWrap = host.querySelector('.seam-ribbon-wrap');
    const track = host.querySelector('.seam-ribbon-track');
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 800 });
    track.scrollTo = vi.fn();
    const cols = [...host.querySelectorAll('.seam-ribbon-col')];
    Object.defineProperty(cols[1], 'offsetLeft', { configurable: true, value: 600 });
    Object.defineProperty(cols[1], 'offsetWidth', { configurable: true, value: 540 });
    expect(focusRibbonPane(host, '%2', { smooth: true })).toBe(true);
    expect(host.querySelector('.seam-ribbon-wrap')).toBe(ribbonWrap);
    expect(track.scrollTo).toHaveBeenCalledWith({ left: 470, behavior: 'smooth' });
    expect(host.querySelectorAll('.seam-ribbon-mini-item')[1].classList.contains('is-active')).toBe(true);

    // Workplane updates active sheet in place
    renderWorkplaneView({
      doc, host, entries: [p1, p2], activePaneId: '%1',
      workplaneState: { panX: 0, panY: 0, zoom: 1, positions: new Map() },
      getStatus: () => 'idle', onZoomPane: vi.fn(), onZoomChange: vi.fn(), onReset: vi.fn(),
    });
    const wp = host.querySelector('.seam-workplane-viewport');
    expect(focusWorkplanePane(host, '%2')).toBe(true);
    expect(host.querySelector('.seam-workplane-viewport')).toBe(wp);
    expect(host.querySelector('.seam-wp-sheet[data-pane-id="%2"]').classList.contains('is-active')).toBe(true);
    dom.window.close();
  });

  it('keeps WebGL on 7-pane Cockpit stage, allocates Terminals lazily, sends visiblePanes, and sends deferSnapshot before zoom-pane', async () => {
    const f = createSessionFixture();
    const webglAddons = [];
    f.win.WebglAddon = {
      WebglAddon: class {
        constructor() { this.disposed = false; webglAddons.push(this); }
        onContextLoss() {}
        dispose() { this.disposed = true; }
      },
    };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      expect(decodeURIComponent(socket.url)).toContain('visiblePanes=active');

      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      const sevenPanes = Array.from({ length: 7 }, (_, i) => ({
        id: '%' + (i + 1), index: i, width: 120, height: 36, cwd: '/app', command: 'zsh', active: i === 0,
      }));
      socket.onmessage({ data: JSON.stringify({
        type: 'layout', windowId: '@1', windowCols: 120, windowRows: 36, zoomed: true, activePaneId: '%1',
        layoutString: 'mock-7',
        tree: { type: 'split', dir: 'row', width: 120, height: 36, children: sevenPanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })) },
        panes: sevenPanes,
      }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 120, rows: 36, text: 'ready' }) });

      // Only stage pane %1 has a Terminal and WebGL addon; off-screen %2..%7 are lazily deferred
      expect(session.panes.get('%1').term).not.toBeNull();
      expect(session.panes.get('%1').webglAddon).not.toBeNull();
      expect(webglAddons).toHaveLength(1);
      for (let i = 2; i <= 7; i++) {
        expect(session.panes.get('%' + i).term).toBeNull();
      }

      socket.sent.length = 0;
      session.selectPane('%2');
      expect(session.panes.get('%2').term).not.toBeNull();
      expect(session.panes.get('%2').webglAddon).not.toBeNull();
      const focusIdx = socket.sent.findIndex((m) => m.type === 'pane-focus' && m.paneId === '%2' && m.deferSnapshot === true);
      const zoomIdx = socket.sent.findIndex((m) => m.type === 'zoom-pane' && m.paneId === '%2' && m.zoomed === true);
      expect(focusIdx).toBeGreaterThanOrEqual(0);
      expect(zoomIdx).toBeGreaterThan(focusIdx);
    } finally {
      session.dispose();
      f.close();
    }
  });
});

describe('collapsed pane close actions across spatial views', () => {
  it('renders close button on wing cards (right and edge drawer) and stops card selection propagation', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const activeEntry = makeMockEntry(doc, '%1', 0, 'claude');
    const bgEntries = [makeMockEntry(doc, '%2', 1, 'codex'), makeMockEntry(doc, '%3', 2, 'git')];
    const onSelect = vi.fn();
    const onClosePane = vi.fn();

    const standaloneCard = createWingCard(doc, bgEntries[0], { status: 'idle', onSelect, onClosePane });
    const standaloneClose = standaloneCard.querySelector('[data-wing-action="close"]');
    expect(standaloneClose).not.toBeNull();
    standaloneClose.click();
    expect(onClosePane).toHaveBeenCalledWith('%2');
    expect(onSelect).not.toHaveBeenCalled();

    onClosePane.mockClear();
    renderCockpitView({
      doc,
      host,
      activeEntry,
      bgEntries,
      cockpitLayout: 'edge',
      edgeOpen: true,
      getStatus: () => 'idle',
      onSelect,
      onClosePane,
    });
    const drawerClose = host.querySelector('.seam-edge-drawer .seam-wing-card[data-pane-id="%3"] [data-wing-action="close"]');
    expect(drawerClose).not.toBeNull();
    drawerClose.click();
    expect(onClosePane).toHaveBeenCalledWith('%3');
    expect(onSelect).not.toHaveBeenCalled();
    dom.window.close();
  });

  it('renders close button on explicit group pane rows only (not subagents) and implicit group header only', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const onSelectGroup = vi.fn();
    const onSelectGroupMember = vi.fn();
    const onClosePane = vi.fn();

    const explicitGroup = buildPaneGroupCardModel({
      groupId: 'sg-1',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%2' }, { type: 'pane', paneId: '%3' }] },
      entriesByPaneId: new Map([
        ['%2', makeMockEntry(doc, '%2', 1, 'codex')],
        ['%3', makeMockEntry(doc, '%3', 2, 'zsh')],
      ]),
      workersByParent: new Map([['%2', [{ id: 'w-1', name: 'helper', parent_pane_id: '%2', state: 'working' }]]]),
    });

    const explicitWrap = createGroupWingCard(doc, explicitGroup, {
      onSelectGroup,
      onSelectGroupMember,
      onDissolveGroup: vi.fn(),
      onSplitIn: vi.fn(),
      onClosePane,
    });
    const rows = [...explicitWrap.querySelectorAll('.seam-group-member-row')];
    expect(rows.find((r) => r.dataset.paneId === '%2')?.querySelector('.seam-member-close[data-wing-action="close"]')).not.toBeNull();
    expect(rows.find((r) => r.dataset.paneId === '%3')?.querySelector('.seam-member-close[data-wing-action="close"]')).not.toBeNull();
    expect(rows.find((r) => r.classList.contains('is-subagent'))?.querySelector('[data-wing-action="close"]')).toBeNull();

    rows.find((r) => r.dataset.paneId === '%3').querySelector('.seam-member-close').click();
    expect(onClosePane).toHaveBeenCalledWith('%3');
    expect(onSelectGroup).not.toHaveBeenCalled();
    expect(onSelectGroupMember).not.toHaveBeenCalled();

    const implicitGroup = buildPaneGroupCardModel({
      groupId: 'team:%4',
      root: { type: 'pane', paneId: '%4' },
      isImplicit: true,
      entriesByPaneId: new Map([['%4', makeMockEntry(doc, '%4', 3, 'lead')]]),
      workersByParent: new Map([['%4', [{ id: 'w-2', name: 'sub', parent_pane_id: '%4', state: 'working' }]]]),
    });
    const implicitWrap = createGroupWingCard(doc, implicitGroup, {
      onSelectGroup,
      onSelectGroupMember,
      onSplitIn: vi.fn(),
      onClosePane,
    });
    expect(implicitWrap.querySelector('.seam-wing-head [data-wing-action="close"]')).not.toBeNull();
    expect(implicitWrap.querySelector('.seam-group-member-row [data-wing-action="close"]')).toBeNull();
    implicitWrap.querySelector('.seam-wing-head [data-wing-action="close"]').click();
    expect(onClosePane).toHaveBeenCalledWith('%4');
    dom.window.close();
  });

  it('renders close button on deck back-cards for standalone and implicit groups (not team workers)', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const activeEntry = makeMockEntry(doc, '%1', 0, 'main');
    const bgEntries = [makeMockEntry(doc, '%2', 1, 'back1'), makeMockEntry(doc, '%3', 2, 'lead')];
    const implicitGroup = buildPaneGroupCardModel({
      groupId: 'team:%3',
      root: { type: 'pane', paneId: '%3' },
      isImplicit: true,
      entriesByPaneId: new Map([['%3', bgEntries[1]]]),
      workersByParent: new Map([['%3', [{ id: 'w-2', name: 'sub', parent_pane_id: '%3', state: 'working' }]]]),
    });
    const onSelect = vi.fn();
    const onClosePane = vi.fn();

    renderDeckView({
      doc,
      host,
      activeEntry,
      bgEntries,
      wingItems: [
        { kind: 'pane', orderKey: 'pane:%2', minIndex: 1, entry: bgEntries[0] },
        { kind: 'group', orderKey: implicitGroup.orderKey, minIndex: implicitGroup.minIndex, groupModel: implicitGroup },
      ],
      teamWorkers: [{ id: 'w-front', name: 'stage-worker', parent_pane_id: '%1', pane_id: '%9', state: 'working' }],
      viewportWidth: 900,
      getStatus: () => 'idle',
      onSelect,
      onClosePane,
    });

    const workerBack = host.querySelector('.seam-deck-back[data-worker-id="w-front"]');
    expect(workerBack).not.toBeNull();
    expect(workerBack.querySelector('[data-wing-action="close"]')).toBeNull();

    const standaloneClose = host.querySelector('.seam-deck-back[data-pane-id="%2"] [data-wing-action="close"]');
    expect(standaloneClose).not.toBeNull();
    standaloneClose.click();
    expect(onClosePane).toHaveBeenCalledWith('%2');
    expect(onSelect).not.toHaveBeenCalled();

    const implicitClose = host.querySelector('.seam-deck-back.is-implicit-group[data-pane-id="%3"] [data-wing-action="close"]');
    expect(implicitClose).not.toBeNull();
    implicitClose.click();
    expect(onClosePane).toHaveBeenCalledWith('%3');
    dom.window.close();
  });

  it('renders close button on workplane sheets without triggering dblclick zoom', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const entries = [makeMockEntry(doc, '%1', 0, 'one'), makeMockEntry(doc, '%2', 1, 'two')];
    const onZoomPane = vi.fn();
    const onClosePane = vi.fn();

    renderWorkplaneView({
      doc,
      host,
      entries,
      activePaneId: '%1',
      workplaneState: { panX: 0, panY: 0, zoom: 1, positions: new Map() },
      getStatus: () => 'idle',
      onZoomPane,
      onClosePane,
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
    });
    const closeBtn = host.querySelector('.seam-wp-sheet[data-pane-id="%2"] .seam-wp-close[data-wing-action="close"]');
    expect(closeBtn).not.toBeNull();
    closeBtn.click();
    expect(onClosePane).toHaveBeenCalledWith('%2');
    closeBtn.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(onZoomPane).not.toHaveBeenCalled();
    dom.window.close();
  });

  it('dispatches native geometry transition with resting box protection and defers layout-echo wing rebuild during Cockpit FLIP', async () => {
    const f = createSessionFixture();
    const posted = [];
    f.win.__anymuxNativeTerminal = true;
    f.win.__anymuxNativeTerminalTransitions = true;
    f.win.webkit = {
      messageHandlers: {
        anymuxNativeTerminal: { postMessage: (msg) => posted.push(msg) },
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const openMsg = posted.find((m) => m.action === 'open');
      expect(openMsg).toBeDefined();
      f.win.__anymuxNativeTerminalEvent({ id: openMsg.id, type: 'open' });
      const ws = session.ws;
      ws.onmessage({ data: JSON.stringify({
        type: 'ready',
        protocol: 1,
        instanceId: '42:123',
        sessionId: '$1',
        windowId: '@1',
        windowCols: 120,
        windowRows: 36,
        zoomed: true,
        sizeLease: 'owner',
        inputAllowed: true,
        foreignClient: false,
        soloClient: true,
      }) });
      emitLayout(ws, { zoomed: true, activePaneId: '%1' });

      f.host.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 680 });
      session.viewport.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 680 });
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ x: 8, y: 8, left: 8, top: 8, width: 700, height: 660 });
      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      p1.el.getBoundingClientRect = () => ({ x: 8, y: 8, left: 8, top: 8, width: 700, height: 660 });
      p1.nativePlaceholder.getBoundingClientRect = () => ({ x: 8, y: 38, left: 8, top: 38, width: 700, height: 630 });
      const wing2 = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      wing2.getBoundingClientRect = () => ({ x: 730, y: 12, left: 730, top: 12, width: 220, height: 100 });
      p2.el.getBoundingClientRect = () => ({ x: 8, y: 8, left: 8, top: 8, width: 700, height: 660 });
      p2.nativePlaceholder.getBoundingClientRect = () => ({ x: 8, y: 38, left: 8, top: 38, width: 700, height: 630 });

      const animCallbacks = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        animCallbacks.push({ el: this, handle });
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];
      vi.spyOn(p2.el, 'animate');
      posted.length = 0;

      session.selectPane('%2');
      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
      const geoMessages = posted.filter((m) => m.action === 'geometry');
      expect(geoMessages).toHaveLength(1);
      expect(geoMessages[0].focusedPaneId).toBe('%2');
      expect(geoMessages[0].transition).toMatchObject({
        durationMs: 340,
        stageClip: { x: 8, y: 8, width: 700, height: 660 },
        incoming: [expect.objectContaining({ paneId: '%2', scale: 0.86, opacity: 0.15 })],
        outgoing: [expect.objectContaining({ paneId: '%1', scale: 0.88, opacity: 0 })],
      });
      expect(posted.some((m) => m.action === 'focus' && m.paneId === '%2')).toBe(true);
      expect(f.host.querySelector('.seam-stage-ghost.is-native-chrome')).not.toBeNull();
      expect(p2.el.animate).toHaveBeenCalledTimes(1);

      // Simulate transformed placeholder mid-animation; reading native geometry must keep resting box
      p2.nativePlaceholder.getBoundingClientRect = () => ({ x: 80, y: 60, left: 80, top: 60, width: 630, height: 567 });
      const midGeo = readNativeTerminalGeometry(f.win, session.viewport, session.panes, () => true, { visible: true, dragging: false });
      expect(midGeo.panes.find((p) => p.paneId === '%2')).toMatchObject({ x: 8, y: 38, width: 700, height: 630 });

      // Simulate tmux echoing layout 20ms later during FLIP: wing DOM must NOT be wiped
      const wingCardAfterSelect = f.host.querySelector('.seam-wing-card[data-pane-id="%1"]');
      emitLayout(ws, { zoomed: true, activePaneId: '%2' });
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%1"]')).toBe(wingCardAfterSelect);
      expect(session._deferredCardRefreshTimer).not.toBeNull();

      animCallbacks.forEach(({ handle }) => handle.onfinish?.());
      expect(f.host.querySelector('.seam-stage-ghost')).toBeNull();
      expect(p2.nativePlaceholder._flipRestBox).toBeUndefined();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('captures web outgoing terminal lines in ghost body and maps multi-pane group member rects in captureFlipRects', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const p1 = makeMockEntry(doc, '%1', 0, 'one');
    const p2 = makeMockEntry(doc, '%2', 1, 'two');
    const p3 = makeMockEntry(doc, '%3', 2, 'three');

    renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2, p3], cockpitLayout: 'right', getStatus: () => 'idle' });
    const stageEl = host.querySelector('.seam-cockpit-stage');
    stageEl.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });
    p1.el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 700, height: 600 });

    const ghost = captureOutgoingStageGhost(host, {
      nativeMode: false,
      getPaneLines: (id) => (id === '%1' ? '$ npm test\n31 passed' : ''),
    });
    expect(ghost).not.toBeNull();
    expect(ghost.ghostEl.classList.contains('is-native-chrome')).toBe(false);
    expect(ghost.ghostEl.querySelector('.seam-stage-ghost-body')?.textContent).toBe('$ npm test\n31 passed');

    const groupCard = createGroupWingCard(doc, {
      groupId: 'sg-1',
      title: 'Group',
      status: 'working',
      memberCount: 2,
      visibleMembers: [
        { key: 'pane:%2', kind: 'pane', paneId: '%2', title: '#2', status: 'working' },
        { key: 'pane:%3', kind: 'pane', paneId: '%3', title: '#3', status: 'idle' },
      ],
      cells: [],
    });
    groupCard.getBoundingClientRect = () => ({ left: 740, top: 20, width: 220, height: 110 });
    host.append(groupCard);
    const rects = captureFlipRects(host);
    expect(rects.get('seam-pane-%2')).toMatchObject({ left: 740, top: 20, width: 220, height: 110, role: 'wing' });
    expect(rects.get('seam-pane-%3')).toMatchObject({ left: 740, top: 20, width: 220, height: 110, role: 'wing' });
    expect(typeof computeNativeStageTransition).toBe('function');
    dom.window.close();
  });

  it('animates the real outgoing stage layer in Web mode, delays WebGL retention until finish, and handles rapid click reversals', async () => {
    const f = createSessionFixture();
    f.win.WebglAddon = {
      WebglAddon: class {
        constructor() { this.disposed = false; }
        onContextLoss() {}
        dispose() { this.disposed = true; }
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      emitLayout(ws, { zoomed: true, activePaneId: '%1', paneCount: 3 });
      await new Promise((r) => setTimeout(r, 10));

      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      const p3 = session.panes.get('%3');
      // Warm %2 before mocking async FLIP so both %1 and %2 hold WebGL addons for rapid-reversal retention testing.
      session.selectPane('%2');
      session.selectPane('%1');
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p1.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%3"]').getBoundingClientRect = () => ({ left: 730, top: 120, width: 220, height: 100 });

      const animCalls = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate(keyframes, options) {
        const handle = { cancelled: false, onfinish: null, oncancel: null, cancel() { this.cancelled = true; } };
        animCalls.push({ el: this, keyframes, options, handle });
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];
      p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });

      session.selectPane('%2');
      await new Promise((r) => setTimeout(r, 10));
      const realGhost = stageEl.querySelector('.seam-stage-ghost.is-real-stage');
      expect(realGhost).not.toBeNull();
      expect(realGhost.contains(p1.el)).toBe(true);
      expect(p1.el.classList.contains('is-stage-exiting')).toBe(true);
      expect(p2.el.classList.contains('is-stage-entering')).toBe(true);
      // Real exiting pane must NOT be double-animated by the FLIP loop
      expect(animCalls.filter((c) => c.el === p1.el)).toHaveLength(0);
      expect(animCalls.some((c) => c.el === realGhost)).toBe(true);
      expect(animCalls.some((c) => c.el === p2.el)).toBe(true);
      // Delayed WebGL retention: p1 stays un-retained until ghost animation finishes
      expect(p1._retainedWebglKey).toBeFalsy();

      // Rapid click back to %1 before %2 finishes must flush the previous ghost and restore %1 cleanly
      f.host.querySelector('.seam-wing-card[data-pane-id="%1"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });
      p1.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.selectPane('%1');
      expect(stageEl.contains(p1.el)).toBe(true);
      expect(p1.el.classList.contains('is-stage-exiting')).toBe(false);
      const secondGhost = stageEl.querySelector('.seam-stage-ghost.is-real-stage');
      expect(secondGhost).not.toBeNull();
      expect(secondGhost.contains(p2.el)).toBe(true);

      // Finish second ghost animations -> WebGL retained for p2 cleanly
      animCalls.forEach(({ handle }) => handle.onfinish?.());
      expect(stageEl.querySelector('.seam-stage-ghost')).toBeNull();
      expect(p2.el.classList.contains('is-stage-exiting')).toBe(false);
      expect(p1.el.classList.contains('is-stage-entering')).toBe(false);
      expect(p2._retainedWebglKey).toBeTruthy();

      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('preserves focus when switching from a split stage group to a single wing pane across intermediate layout echoes', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      emitLayout(ws, { zoomed: false, activePaneId: '%1', paneCount: 3 });

      session.splitPaneIntoStage('%2', 'right', '%1');
      emitLayout(ws, { zoomed: false, activePaneId: '%2', paneCount: 3 });

      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      for (const id of ['%1', '%2', '%3']) {
        const entry = session.panes.get(id);
        entry.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      }
      f.host.querySelector('.seam-wing-card[data-pane-id="%3"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      session.selectPane('%3');
      expect(session.activePaneId).toBe('%3');
      expect(session._pendingZoomTarget?.preserveFocus).toBe(true);
      expect(session._pendingZoomTarget?.paneId).toBe('%3');

      // Intermediate unzoomed layout echo with old activePaneId %2 must NOT revert activePaneId back to %2
      emitLayout(ws, { zoomed: false, activePaneId: '%2', paneCount: 3 });
      expect(session.activePaneId).toBe('%3');
      expect(stageEl.contains(session.panes.get('%3').el)).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('prevents initial Cockpit visiblePanes deadlock by requesting active when saved stageGroup is stale single pane and reporting pane-focus on layout', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      stageGroup: { type: 'pane', paneId: '%2' },
    });
    try {
      await session.ready;
      const ws = f.sockets[0];
      expect(decodeURIComponent(ws.url)).toContain('visiblePanes=active');

      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      // Server actually focuses %1 while saved stageGroup had %2; snapshot only %2 arrives first
      emitLayout(ws, { zoomed: true, activePaneId: '%1', paneCount: 3 });
      // Before becoming 'live', client reports pane-focus for %1 because layoutReceived is already true
      expect(ws.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%1')).toBe(true);

      // Even if applyStageViewPrefs updates stageGroup while still connecting, reportPaneFocus also fires
      ws.sent.length = 0;
      session.applyStageViewPrefs({ mode: 'cockpit', stageGroup: { type: 'pane', paneId: '%3' } });
      expect(ws.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%3')).toBe(true);

      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%3', seq: 1, cols: 120, rows: 36, text: 'hydrated %3' }) });
      expect(session.status).toBe('live');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('buffers snapshot and live output for not-yet-mounted lazy wing panes and hydrates them when selected', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
    });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      emitLayout(ws, { zoomed: true, activePaneId: '%1', paneCount: 3 });
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 120, rows: 36, text: 'pane 1' }) });
      expect(session.status).toBe('live');

      const p2 = session.panes.get('%2');
      expect(p2.term).toBeNull();
      // Server sends snapshot + output for lazy wing pane %2 while it is not mounted yet
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 4, cols: 120, rows: 36, text: 'buffered snap' }) });
      ws.onmessage({ data: encodeOutputBinary({ paneId: '%2', seq: 5, text: ' + tail' }) });
      expect(p2._pendingSnapshot).not.toBeNull();
      expect(p2._pendingOutput).toHaveLength(1);

      // Selecting %2 mounts it and drains both buffered snapshot and buffered output immediately
      session.selectPane('%2');
      await new Promise((r) => setTimeout(r, 10));
      expect(p2.term).not.toBeNull();
      expect(p2.hydrated).toBe(true);
      expect(p2._pendingSnapshot).toBeNull();
      expect(p2.term.writes.map((w) => new TextDecoder().decode(w)).join('')).toContain('buffered snap');
      expect(p2.term.writes.map((w) => new TextDecoder().decode(w)).join('')).toContain(' + tail');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('prepends real outgoing stage layer beneath incoming 2-pane split stage and animates split container cohesively', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
        stageLayout: true,
      }) });
      emitLayout(ws, { zoomed: false, activePaneId: '%1', paneCount: 3 });

      session.splitPaneIntoStage('%2', 'right', '%1');
      emitLayout(ws, { zoomed: false, activePaneId: '%2', paneCount: 3 });
      const groupId = session.activeStageGroupId;
      expect(groupId).toBeTruthy();

      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      for (const id of ['%1', '%2', '%3']) {
        session.panes.get(id).el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 345, height: 660 });
      }
      f.host.querySelector('.seam-wing-card[data-pane-id="%3"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      session.selectPane('%3');
      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      const p3 = session.panes.get('%3');
      p3.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      const groupCard = f.host.querySelector(`.seam-wing-group-wrap[data-group-id="${groupId}"]`);
      expect(groupCard).not.toBeNull();
      groupCard.getBoundingClientRect = () => ({ left: 730, top: 120, width: 220, height: 120 });

      const animCalls = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate(keyframes, options) {
        const handle = { cancelled: false, onfinish: null, oncancel: null, cancel() { this.cancelled = true; } };
        animCalls.push({ el: this, keyframes, options, handle });
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];
      const origSplitRect = stageEl.getBoundingClientRect;
      f.win.HTMLElement.prototype.getBoundingClientRect = function mockRect() {
        if (this.classList?.contains('seam-stage-split') || this.classList?.contains('is-stage-split')) {
          return { left: 8, top: 8, width: 700, height: 660 };
        }
        return origSplitRect ? { left: 0, top: 0, width: 0, height: 0 } : { left: 0, top: 0, width: 0, height: 0 };
      };
      // Now switch from single pane %3 to 2-pane split group [%1, %2]
      session.selectStageGroup(groupId);

      const ghost = stageEl.querySelector('.seam-stage-ghost.is-real-stage');
      const splitEl = [...stageEl.children].find((c) => c.classList?.contains('seam-split'));
      expect(ghost).not.toBeNull();
      expect(splitEl).not.toBeNull();
      expect(stageEl.firstElementChild).toBe(ghost);
      expect(splitEl.classList.contains('is-stage-entering')).toBe(true);
      expect(animCalls.some((c) => c.el === splitEl)).toBe(true);
      expect(animCalls.filter((c) => c.el === p1.el || c.el === p2.el)).toHaveLength(0);

      animCalls.forEach(({ handle }) => handle.onfinish?.());
      expect(splitEl.classList.contains('is-stage-entering')).toBe(false);
      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('defers background wing rebuilds during pointer press so background updates cannot swallow card clicks', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });
      const cardBefore = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      expect(cardBefore).not.toBeNull();

      cardBefore.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, bubbles: true }));
      ws.onmessage({ data: JSON.stringify({
        type: 'pane-summary',
        summaries: [{ paneId: '%2', text: 'updated while pressed', kindHint: 'output' }],
      }) });
      f.win.document.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));

      // Card node must remain connected until pointerup + click finish
      expect(cardBefore.isConnected).toBe(true);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"]')).toBe(cardBefore);

      f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, bubbles: true }));
      cardBefore.click();
      expect(session.activePaneId).toBe('%2');

      vi.advanceTimersByTime(100);
      expect(session._wingPointerActive).toBe(false);
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('recovers micro-drag click cancellation on draggable wing cards while ignoring real drags and completed drops', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const doc = dom.window.document;
    const onSelect = vi.fn();
    const card = createWingCard(doc, { paneId: '%2', meta: { index: 1, title: 'worker' } }, {
      onSelect,
      enableDrag: true,
    });
    doc.body.append(card);

    // 1. Short micro-movement (<12px) cancelled dragend restores selection
    card.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    const evMicro = new dom.window.MouseEvent('dragend', { clientX: 104, clientY: 102, bubbles: true });
    Object.defineProperty(evMicro, 'dataTransfer', { value: { dropEffect: 'none' } });
    card.dispatchEvent(evMicro);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith('%2');

    // 2. Real long drag (>12px) cancelled does NOT select
    card.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    const evLong = new dom.window.MouseEvent('dragend', { clientX: 300, clientY: 100, bubbles: true });
    Object.defineProperty(evLong, 'dataTransfer', { value: { dropEffect: 'none' } });
    card.dispatchEvent(evLong);
    expect(onSelect).toHaveBeenCalledTimes(1);

    // 3. Completed drop (dropEffect !== 'none') does NOT select
    card.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    const evDrop = new dom.window.MouseEvent('dragend', { clientX: 104, clientY: 102, bubbles: true });
    Object.defineProperty(evDrop, 'dataTransfer', { value: { dropEffect: 'move' } });
    card.dispatchEvent(evDrop);
    expect(onSelect).toHaveBeenCalledTimes(1);
    dom.window.close();
  });

  it('preserves zoom border row calibration and ignores transformed FLIP rects when measuring cell metrics', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 194, windowRows: 75, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      ws.onmessage({ data: JSON.stringify({
        type: 'layout', windowCols: 194, windowRows: 75, zoomed: true, activePaneId: '%1',
        layoutString: 'layout-z',
        tree: { type: 'pane', paneId: '%1' },
        panes: [
          { id: '%1', index: 0, active: true, width: 194, height: 74, title: 'main', command: 'zsh', kind: 'terminal' },
          { id: '%2', index: 1, active: false, width: 64, height: 16, title: 'bg', command: 'zsh', kind: 'terminal' },
        ],
      }) });
      // Host & stage exact dimensions for 194x74 with 10x20 cells, where %1 has borderRows = 75 - 74 = 1
      // w = 194 * 10 + PANE_PAD_X(16) = 1956, h = 75 * 20 + (PANE_RAIL_PX(30) + PANE_PAD_Y(10) - 1*20) = 1520
      Object.defineProperty(session.treeHost, 'clientWidth', { configurable: true, value: 2220 });
      Object.defineProperty(session.treeHost, 'clientHeight', { configurable: true, value: 1536 });
      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      p1.term._core = { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } };
      Object.defineProperty(p1.el, 'clientWidth', { configurable: true, value: 1956 });
      Object.defineProperty(p1.el, 'clientHeight', { configurable: true, value: 1520 });
      Object.defineProperty(p2.el, 'clientWidth', { configurable: true, value: 1956 });
      Object.defineProperty(p2.el, 'clientHeight', { configurable: true, value: 1520 });
      Object.defineProperty(p1.body, 'clientWidth', { configurable: true, value: 1956 });
      Object.defineProperty(p1.body, 'clientHeight', { configurable: true, value: 1490 });
      Object.defineProperty(p2.body, 'clientWidth', { configurable: true, value: 1956 });
      Object.defineProperty(p2.body, 'clientHeight', { configurable: true, value: 1490 });

      ws.sent.length = 0;
      session.selectPane('%2');
      expect(p2.term).not.toBeNull();
      p2.el.classList.add('is-stage-entering');
      const screen2 = f.win.document.createElement('div');
      screen2.className = 'xterm-screen';
      screen2.getBoundingClientRect = () => ({ width: 512, height: 256 });
      p2.body.append(screen2);
      p2.term._core = {};

      expect(session._cellMetrics()).toEqual({ width: 10, height: 20 });
      expect(session._measureWindowGrid()).toEqual({ cols: 194, rows: 75 });
      vi.advanceTimersByTime(60);
      expect(ws.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('syncs lazy/restoring terminal grid to updated meta size on finishRestore and repairs stage renderers in playFlip onDone', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });
      session.selectPane('%2');
      const p2 = session.panes.get('%2');
      p2.term.cols = 64;
      p2.term.rows = 16;

      // Start snapshot restore at 64x16, then update layout meta to 194x74 before write finishes
      let finishWrite = null;
      p2.term.write = (_data, cb) => { finishWrite = cb; };
      const payload = new Uint8Array([0x02, 0, 1, 0, 0, 0, 1, 0, 64, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0, 65]);
      session._applySnapshotFrame(p2, { kind: 'snapshot', paneId: '%2', seq: 1, cols: 64, rows: 16, historyLines: 0, historyTotal: 0, data: payload }, session.epoch);
      expect(p2.restoring).toBe(true);
      p2.meta.width = 194;
      p2.meta.height = 74;

      finishWrite?.();
      expect(p2.restoring).toBe(false);
      expect(p2.term.cols).toBe(194);
      expect(p2.term.rows).toBe(74);

      // Verify playFlip onDone repairs paused/drifted WebGL renderer on the newly staged pane
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      const p3 = session.panes.get('%3');
      p3.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%3"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      const animHandles = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        animHandles.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      session.selectPane('%3');
      const refreshRows = vi.fn();
      const handleResize = vi.fn();
      const canvas = f.win.document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 640;
      p3.body.append(canvas);
      p3.term.cols = 194;
      p3.term.rows = 74;
      p3.term._core = {
        _renderService: {
          _isPaused: true,
          _needsFullRefresh: true,
          refreshRows,
          _renderer: {
            value: {
              _canvas: canvas,
              _devicePixelRatio: 1,
              _model: { cols: 64, rows: 16 },
              dimensions: {
                device: { canvas: { width: 1280, height: 640 } },
                css: { cell: { width: 10, height: 20 }, canvas: { width: 640, height: 320 } },
              },
              handleResize,
            },
          },
        },
      };

      expect(animHandles.length).toBeGreaterThan(0);
      animHandles.forEach((h) => h.onfinish?.());
      expect(refreshRows).toHaveBeenCalledWith(0, 73, true);
      expect(handleResize).toHaveBeenCalledWith(194, 74);

      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('batches agent-status wing rebuilds, skips parked background churn, and flushes updates on unpark', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      const fivePanes = Array.from({ length: 5 }, (_, i) => ({
        id: '%' + (i + 1), index: i, width: 120, height: 36, cwd: '/app', command: 'zsh', active: i === 0,
      }));
      socket.onmessage({ data: JSON.stringify({
        type: 'layout', windowId: '@1', windowCols: 120, windowRows: 36, zoomed: true, activePaneId: '%1',
        layoutString: 'mock-5',
        tree: { type: 'split', dir: 'row', width: 120, height: 36, children: fivePanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })) },
        panes: fivePanes,
      }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 120, rows: 36, text: 'ready' }) });

      const wing = f.host.querySelector('.seam-cockpit-wing');
      expect(wing).not.toBeNull();
      let wingRebuilds = 0;
      f.win.PerfTelemetry = {
        schedulePatch: (hostEl) => {
          if (hostEl === session.treeHost) wingRebuilds += 1;
        },
      };

      // One agent-status-changed event must batch all 5 pane updates into a single wing refresh
      f.win.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));
      expect(wingRebuilds).toBe(1);

      // While parked, background agent-status-changed and pane-summary skip wing DOM rebuilds
      wingRebuilds = 0;
      session.setParked(true);
      f.win.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));
      f.win.document.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));
      socket.onmessage({ data: JSON.stringify({
        type: 'pane-summary',
        summaries: { '%2': { text: 'parked-summary-line', kindHint: 'output', updatedAt: Date.now() } },
      }) });
      expect(wingRebuilds).toBe(0);
      expect(session._dirtyAgentVisualsWhileParked).toBe(true);
      expect(session._dirtySpatialCardsWhileParked).toBe(true);

      // Returning to foreground flushes the latest agent visuals and pane summary
      session.setParked(false);
      expect(wingRebuilds).toBe(1);
      expect(session._dirtyAgentVisualsWhileParked).toBe(false);
      expect(session._dirtySpatialCardsWhileParked).toBe(false);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%2"]')?.textContent || '').toContain('parked-summary-line');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('dispatches tmux pane-focus and zoom-pane before onContext publishes sidebar updates on selectPane', async () => {
    const f = createSessionFixture();
    let sentDuringContext = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      onContext: () => {
        sentDuringContext = f.sockets[0]?.sent?.slice() || [];
      },
    });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'layout', windowId: '@1', windowCols: 120, windowRows: 36, zoomed: true, activePaneId: '%1',
        layoutString: 'mock-2',
        tree: { type: 'split', dir: 'row', width: 120, height: 36, children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          { type: 'pane', paneId: '%2', width: 60, height: 36 },
        ] },
        panes: [
          { id: '%1', index: 0, width: 60, height: 36, cwd: '/app', command: 'zsh', active: true },
          { id: '%2', index: 1, width: 60, height: 36, cwd: '/app', command: 'zsh', active: false },
        ],
      }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 120, rows: 36, text: 'ready' }) });

      socket.sent.length = 0;
      sentDuringContext = [];
      session.selectPane('%2');
      expect(sentDuringContext.some((m) => m.type === 'pane-focus' && m.paneId === '%2' && m.deferSnapshot === true)).toBe(true);
      expect(sentDuringContext.some((m) => m.type === 'zoom-pane' && m.paneId === '%2' && m.zoomed === true)).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('opens lazy zoomed stage panes at zoomed grid before rendering, preserves off-stage/exiting terminal size during switch, and restores tiled sizes on unzoom', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 194, windowRows: 75, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      ws.onmessage({ data: JSON.stringify({
        type: 'layout', windowCols: 194, windowRows: 75, zoomed: true, activePaneId: '%1',
        layoutString: 'layout-z',
        tree: { type: 'split', dir: 'row', width: 194, height: 75, children: [
          { type: 'pane', paneId: '%1', width: 194, height: 74 },
          { type: 'pane', paneId: '%2', width: 64, height: 16 },
        ] },
        panes: [
          { id: '%1', index: 0, active: true, width: 194, height: 74, title: 'main', command: 'agy', kind: 'terminal' },
          { id: '%2', index: 1, active: false, width: 64, height: 16, title: 'bg', command: 'agy', kind: 'terminal' },
        ],
      }) });
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 194, rows: 74, text: 'pane1-zoomed' }) });

      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      expect(p1.term.cols).toBe(194);
      expect(p1.term.rows).toBe(74);

      // Spy on _renderTree to verify pane-focus + zoom-pane are sent BEFORE animation starts
      ws.sent.length = 0;
      let sentBeforeRender = [];
      const origRenderTree = session._renderTree.bind(session);
      session._renderTree = (opts) => {
        sentBeforeRender = ws.sent.slice();
        return origRenderTree(opts);
      };

      session.selectPane('%2');
      session._renderTree = origRenderTree;

      expect(sentBeforeRender.some((m) => m.type === 'pane-focus' && m.paneId === '%2' && m.deferSnapshot === true)).toBe(true);
      expect(sentBeforeRender.some((m) => m.type === 'zoom-pane' && m.paneId === '%2' && m.zoomed === true)).toBe(true);
      // %2 opens directly at zoomed grid (194x74) instead of stale tiled meta (64x16)
      expect(p2.term.cols).toBe(194);
      expect(p2.term.rows).toBe(74);

      // Intermediate unzoomed layout emitted during select-pane -> resize-pane -Z must NOT shrink %1 (off-stage) or %2 (pending zoom)
      ws.onmessage({ data: JSON.stringify({
        type: 'layout', windowCols: 194, windowRows: 75, zoomed: false, activePaneId: '%2',
        layoutString: 'layout-t',
        tree: { type: 'split', dir: 'row', width: 194, height: 75, children: [
          { type: 'pane', paneId: '%1', width: 64, height: 16 },
          { type: 'pane', paneId: '%2', width: 64, height: 16 },
        ] },
        panes: [
          { id: '%1', index: 0, active: false, width: 64, height: 16, title: 'main', command: 'agy', kind: 'terminal' },
          { id: '%2', index: 1, active: true, width: 64, height: 16, title: 'bg', command: 'agy', kind: 'terminal' },
        ],
      }) });
      expect(p1.term.cols).toBe(194);
      expect(p1.term.rows).toBe(74);
      expect(p2.term.cols).toBe(194);
      expect(p2.term.rows).toBe(74);

      // Switching back to tile mode explicitly unzooms and resizes panes to tiled dims
      session.setStageMode('tile');
      ws.onmessage({ data: JSON.stringify({
        type: 'layout', windowCols: 194, windowRows: 75, zoomed: false, activePaneId: '%2',
        layoutString: 'layout-t',
        tree: { type: 'split', dir: 'row', width: 194, height: 75, children: [
          { type: 'pane', paneId: '%1', width: 64, height: 16 },
          { type: 'pane', paneId: '%2', width: 64, height: 16 },
        ] },
        panes: [
          { id: '%1', index: 0, active: false, width: 64, height: 16, title: 'main', command: 'agy', kind: 'terminal' },
          { id: '%2', index: 1, active: true, width: 64, height: 16, title: 'bg', command: 'agy', kind: 'terminal' },
        ],
      }) });
      expect(p1.term.cols).toBe(64);
      expect(p1.term.rows).toBe(16);
      expect(p2.term.cols).toBe(64);
      expect(p2.term.rows).toBe(16);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('flushes active FLIP classes cleanly on rapid switch and ignores delayed async oncancel from superseded animations', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    const origAnimate = f.win.HTMLElement.prototype.animate;
    const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });

      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      const p3 = session.panes.get('%3');
      // Warm %2 before mocking async FLIP so both %1 and %2 hold WebGL addons for rapid-reversal retention testing.
      session.selectPane('%2');
      session.selectPane('%1');
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p1.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p3.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      const card2 = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      const card3 = f.host.querySelector('.seam-wing-card[data-pane-id="%3"]');
      if (card2) card2.getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });
      if (card3) card3.getBoundingClientRect = () => ({ left: 730, top: 122, width: 220, height: 100 });

      const allHandles = [];
      const activeAnimsByEl = new WeakMap();
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        allHandles.push(handle);
        const list = activeAnimsByEl.get(this) || [];
        list.push(handle);
        activeAnimsByEl.set(this, list);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = function mockGetAnimations() {
        return activeAnimsByEl.get(this) || [];
      };

      // Switch 1: %1 -> %2
      session.selectPane('%2');
      const handles1 = allHandles.splice(0);
      expect(handles1.length).toBeGreaterThan(0);
      expect(p2.el.classList.contains('is-stage-entering')).toBe(true);

      // Update %3 wing rect for switch 2 and rapidly interrupt with %2 -> %3
      const card3Now = f.host.querySelector('.seam-wing-card[data-pane-id="%3"]');
      if (card3Now) card3Now.getBoundingClientRect = () => ({ left: 730, top: 122, width: 220, height: 100 });
      session.selectPane('%3');
      const handles2 = allHandles.splice(0);
      expect(handles2.length).toBeGreaterThan(0);
      expect(p2.el.classList.contains('is-stage-entering')).toBe(false);
      expect(p3.el.classList.contains('is-stage-entering')).toBe(true);

      // Simulate WebKit delivering Switch 1's async oncancel AFTER Switch 2 started
      handles1.forEach((h) => h.oncancel?.());
      expect(session._spatialFlipUntil).toBeGreaterThan(0);
      expect(p3.el.classList.contains('is-stage-entering')).toBe(true);

      // Finishing Switch 2 cleans up normally
      handles2.forEach((h) => h.onfinish?.());
      expect(session._spatialFlipUntil).toBe(0);
      expect(p3.el.classList.contains('is-stage-entering')).toBe(false);
    } finally {
      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
      session.dispose();
      f.close();
    }
  });

  it('toggles .is-stage-transitioning around FLIP animations and skips eager getPaneLines clone when preserveRealStage is true', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const doc = dom.window.document;
    const host = doc.getElementById('stage');
    const p1 = makeMockEntry(doc, '%1', 0, 'one');
    const p2 = makeMockEntry(doc, '%2', 1, 'two');

    renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2], cockpitLayout: 'right', getStatus: () => 'idle' });
    const stageEl = host.querySelector('.seam-cockpit-stage');
    stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 600 });
    p1.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 600 });
    const card2 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    card2.getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

    const getPaneLines = vi.fn(() => 'SHOULD_NOT_BE_READ_EAGERLY');
    const beforeMap = captureFlipRects(host);
    const outgoingGhost = captureOutgoingStageGhost(host, {
      nativeMode: false,
      preserveRealStage: true,
      getPaneLines,
    });
    expect(outgoingGhost).not.toBeNull();
    expect(getPaneLines).not.toHaveBeenCalled();

    renderCockpitView({ doc, host, activeEntry: p2, bgEntries: [p1], cockpitLayout: 'right', getStatus: () => 'idle' });
    host.querySelector('.seam-cockpit-stage').getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 600 });
    p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 600 });
    host.querySelector('.seam-wing-card[data-pane-id="%1"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

    const handles = [];
    const origAnimate = dom.window.HTMLElement.prototype.animate;
    dom.window.HTMLElement.prototype.animate = function mockAnimate() {
      const h = { onfinish: null, oncancel: null, cancel() {} };
      handles.push(h);
      return h;
    };

    playFlip(host, beforeMap, { activePaneId: '%2', nativeMode: false, outgoingGhost });
    expect(getPaneLines).not.toHaveBeenCalled();
    expect(host.classList.contains('is-stage-transitioning')).toBe(true);

    handles.forEach((h) => h.onfinish?.());
    expect(host.classList.contains('is-stage-transitioning')).toBe(false);

    // Flushing mid-flight also clears .is-stage-transitioning
    host.classList.add('is-stage-transitioning');
    flushActiveFlipAnimations(host);
    expect(host.classList.contains('is-stage-transitioning')).toBe(false);

    dom.window.HTMLElement.prototype.animate = origAnimate;
    dom.window.close();
  });

  it('defers same-size hydrated snapshots and WebGL addon compilation until active FLIP finishes', async () => {
    const f = createSessionFixture();
    let webglConstructCount = 0;
    f.win.WebglAddon = {
      WebglAddon: class {
        constructor() { webglConstructCount += 1; this.disposed = false; }
        onContextLoss() {}
        dispose() { this.disposed = true; }
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    const origAnimate = f.win.HTMLElement.prototype.animate;
    const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });
      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');

      // Pre-hydrate %2 cleanly in non-animated path (or finish initial attach) then drop its addon to test deferred attach
      session.selectPane('%2');
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 10, cols: 120, rows: 36, text: 'BASE_2' }) });
      await new Promise((r) => setTimeout(r, 15));
      p2.webglAddon?.dispose?.();
      p2.webglAddon = null;
      session.selectPane('%1');
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 11, cols: 120, rows: 36, text: 'BASE_1' }) });
      await new Promise((r) => setTimeout(r, 15));
      webglConstructCount = 0;

      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p1.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      const card2 = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      if (card2) card2.getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      const handles = [];
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        handles.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      const writeSpy = vi.spyOn(p2.term, 'write');
      session.selectPane('%2');
      expect(handles.length).toBeGreaterThan(0);
      expect(session.treeHost.classList.contains('is-stage-transitioning')).toBe(true);

      // Frame 1 while FLIP is active: WebGL shader compile must remain deferred
      await new Promise((r) => setTimeout(r, 15));
      expect(webglConstructCount).toBe(0);

      // Same-size hydrated snapshot + output arriving mid-FLIP must be deferred without writing on main thread yet
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 20, cols: 120, rows: 36, text: 'DEFERRED_SNAP' }) });
      ws.onmessage({ data: encodeOutputBinary({ paneId: '%2', seq: 21, text: '+TAIL' }) });
      expect(p2._flipDeferredSnapshot).not.toBeNull();
      expect(writeSpy).not.toHaveBeenCalled();

      // Completing FLIP flushes deferred snapshot + queued output and schedules WebGL attachment promptly
      handles.forEach((h) => h.onfinish?.());
      expect(session.treeHost.classList.contains('is-stage-transitioning')).toBe(false);
      expect(p2._flipDeferredSnapshot).toBeNull();

      await new Promise((r) => setTimeout(r, 30));
      expect(writeSpy).toHaveBeenCalled();
      const writes = writeSpy.mock.calls.map(([arg]) => Buffer.from(arg).toString('utf8'));
      expect(writes.some((w) => w.includes('DEFERRED_SNAP'))).toBe(true);
      expect(writes.some((w) => w.includes('+TAIL'))).toBe(true);
      expect(webglConstructCount).toBeGreaterThanOrEqual(1);
    } finally {
      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
      session.dispose();
      f.close();
    }
  });

  it('renders 3-tier wing/deck/workplane semantic cards, preserves inward 3D FLIP transformOrigin, and animates Y-axis wing reorders', () => {
    const dom = new JSDOM('<div id="host"></div>');
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    const now = Date.now();
    const activeEntry = makeMockEntry(doc, '%1', 0, 'main');
    const e2 = makeMockEntry(doc, '%2', 1, 'claude');
    const e3 = makeMockEntry(doc, '%3', 2, 'codex');

    const getCardModel = (entry) => {
      if (entry.paneId === '%2') {
        return {
          paneId: '%2', index: 1, title: 'claude', status: 'working', compact: false, staleDone: false,
          unread: false, iconSvg: '', actionVerb: '编辑', primaryText: 'Updating stage view',
          primaryTone: 'default', metaItems: ['opus', '±2'], contextPct: 86, contextLevel: 'danger',
          updatedAt: now - 120_000, spineSnippet: 'Updating stage view',
        };
      }
      return {
        paneId: '%3', index: 2, title: 'codex', status: 'done', compact: false, staleDone: false,
        unread: true, iconSvg: '', actionVerb: '', primaryText: 'Tests green',
        primaryTone: 'success', metaItems: ['gpt-5'], contextPct: 45, contextLevel: null,
        updatedAt: now - 60_000, spineSnippet: 'Tests green',
      };
    };

    const animCalls = [];
    win.HTMLElement.prototype.animate = function mockAnimate(keyframes, timing) {
      animCalls.push({ el: this, keyframes, timing });
      return { onfinish: null, oncancel: null, cancel() {} };
    };
    win.HTMLElement.prototype.getAnimations = () => [];
    const origGetComputedStyle = win.getComputedStyle;
    win.getComputedStyle = (el) => ({
      transform: el.dataset?.flipRole === 'wing' ? 'matrix3d(0.99, 0, 0.13, 0, 0, 1, 0, 0, -0.13, 0, 0.99, 0, 0, 0, 0, 1)' : 'none',
      transformOrigin: el.dataset?.flipRole === 'wing' ? '220px 44px' : 'center center',
    });

    // Initial cockpit mount triggers 18ms staggered fade-slide on wing cards
    renderCockpitView({
      doc, host, activeEntry, bgEntries: [e2, e3], cockpitLayout: 'right', edgeOpen: false,
      getStatus: (e) => (e.paneId === '%2' ? 'working' : 'done'), getCardModel, onSelect: vi.fn(),
    });
    expect(animCalls.some((c) => c.timing?.delay === 18 && c.timing?.duration === 180)).toBe(true);
    const card2 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    const card3 = host.querySelector('.seam-wing-card[data-pane-id="%3"]');
    expect(card2.querySelector('.seam-wing-verb')?.textContent).toBe('编辑');
    expect(card2.querySelector('.seam-wing-meta-left')?.textContent).toBe('opus · ±2');
    expect(card2.querySelector('.seam-ctx-chip.is-danger')?.textContent).toBe('86%');
    expect(card2.querySelector('.seam-wing-time')?.dataset.ts).toBe(String(now - 120_000));
    expect(card3.classList.contains('is-unread')).toBe(true);

    // Unchanged card order -> skips wing FLIP animation even when height changes
    animCalls.length = 0;
    const origOffsetDesc = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'offsetTop');
    let extraHeight = false;
    Object.defineProperty(win.HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get() {
        const siblings = this.parentElement ? [...this.parentElement.querySelectorAll('.seam-wing-card')] : [];
        const idx = siblings.indexOf(this);
        if (idx < 0) return 0;
        return 20 + idx * (extraHeight ? 110 : 90);
      },
    });
    extraHeight = true;
    refreshWingContainer(host, { bgEntries: [e2, e3] });
    expect(animCalls.some((c) => c.timing?.duration === 200)).toBe(false);

    // Reorder Y positions and refresh wing container -> Y-axis reorder FLIP uses offsetTop and preserves transformOrigin
    animCalls.length = 0;
    extraHeight = false;
    refreshWingContainer(host, { bgEntries: [e3, e2] });
    if (origOffsetDesc) Object.defineProperty(win.HTMLElement.prototype, 'offsetTop', origOffsetDesc);
    else delete win.HTMLElement.prototype.offsetTop;
    const reorderCall = animCalls.find((c) => c.timing?.duration === 200);
    expect(reorderCall).toBeTruthy();
    expect(reorderCall.keyframes[0].transformOrigin).toBe('220px 44px');

    // playFlip preserves computed transformOrigin ('220px 44px') instead of overwriting with 'center center'
    animCalls.length = 0;
    const flippedWing = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    flippedWing.getBoundingClientRect = () => ({ left: 730, top: 180, width: 220, height: 80 });
    const beforeMap = new Map([['seam-pane-%2', { role: 'wing', left: 730, top: 40, width: 220, height: 80 }]]);
    playFlip(host, beforeMap, { activePaneId: '%1' });
    const flipCall = animCalls.find((c) => c.el === flippedWing && c.timing?.duration === 220);
    expect(flipCall.keyframes[0].transformOrigin).toBe('220px 44px');
    expect(flipCall.keyframes[1].transformOrigin).toBe('220px 44px');
    win.getComputedStyle = origGetComputedStyle;

    // Deck parity: .is-unread + .seam-wing-verb inside .seam-deck-body
    renderDeckView({
      doc, host, activeEntry, bgEntries: [e2, e3], viewportWidth: 900,
      getStatus: (e) => (e.paneId === '%2' ? 'working' : 'done'), getCardModel, onSelect: vi.fn(),
    });
    expect(host.querySelector('.seam-deck-back[data-pane-id="%2"] .seam-deck-body .seam-wing-verb')?.textContent).toBe('编辑');
    expect(host.querySelector('.seam-deck-back[data-pane-id="%3"]')?.classList.contains('is-unread')).toBe(true);

    // Workplane parity: getCardModel, dataset.status, .is-unread, .seam-wing-verb, .seam-wing-meta-left
    renderWorkplaneView({
      doc, host, entries: [activeEntry, e2, e3], activePaneId: '%1',
      workplaneState: { panX: 0, panY: 0, zoom: 1, positions: new Map() },
      getStatus: (e) => (e.paneId === '%2' ? 'working' : e.paneId === '%3' ? 'done' : 'idle'),
      getCardModel, onZoomPane: vi.fn(),
    });
    const wpSheet2 = host.querySelector('.seam-wp-sheet[data-pane-id="%2"]');
    const wpSheet3 = host.querySelector('.seam-wp-sheet[data-pane-id="%3"]');
    expect(wpSheet2.dataset.status).toBe('working');
    expect(wpSheet2.querySelector('.seam-wp-tail .seam-wing-verb')?.textContent).toBe('编辑');
    expect(wpSheet2.querySelector('.seam-wp-tail .seam-wing-meta-left')?.textContent).toBe('opus · ±2');
    expect(wpSheet3.classList.contains('is-unread')).toBe(true);
    dom.window.close();
  });

  it('forwards _skipWingFlip on existing cockpit layout without leaking it, and uses 340ms native transition in Deck mode', () => {
    const dom = new JSDOM('<div id="host"></div>');
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    const p1 = makeMockEntry(doc, '%1', 0, 'one');
    const p2 = makeMockEntry(doc, '%2', 1, 'two');
    const p3 = makeMockEntry(doc, '%3', 2, 'three');
    const animCalls = [];
    win.HTMLElement.prototype.animate = function mockAnimate(kf, opt) {
      animCalls.push({ el: this, kf, opt });
      return { onfinish: null, oncancel: null, cancel() {} };
    };

    renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2, p3], cockpitLayout: 'right', getStatus: () => 'idle', _skipWingFlip: true });
    expect(animCalls).toHaveLength(0);

    // Existing layout with _skipWingFlip: true must skip animateWingCards
    renderCockpitView({ doc, host, activeEntry: p2, bgEntries: [p1, p3], cockpitLayout: 'right', getStatus: () => 'idle', _skipWingFlip: true });
    expect(animCalls).toHaveLength(0);

    // Subsequent refreshWingContainer without _skipWingFlip sees reorder (was NOT leaked onto view.options)
    const origOffsetDesc = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'offsetTop');
    Object.defineProperty(win.HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get() {
        const siblings = this.parentElement ? [...this.parentElement.querySelectorAll('.seam-wing-card')] : [];
        const idx = siblings.indexOf(this);
        return idx >= 0 ? 20 + idx * 90 : 0;
      },
    });
    refreshWingContainer(host, { bgEntries: [p3, p1] }); // updates baseline order [p3, p1]
    animCalls.length = 0;
    refreshWingContainer(host, { bgEntries: [p1, p3] });
    if (origOffsetDesc) Object.defineProperty(win.HTMLElement.prototype, 'offsetTop', origOffsetDesc);
    else delete win.HTMLElement.prototype.offsetTop;
    expect(animCalls.some((c) => c.opt?.duration === 200)).toBe(true);

    // Deck mode native transition aligns to 340ms
    renderDeckView({ doc, host, activeEntry: p1, bgEntries: [p2, p3], viewportWidth: 900, getStatus: () => 'idle' });
    const stageEl = host.querySelector('.seam-deck-front');
    stageEl.getBoundingClientRect = () => ({ left: 10, top: 40, width: 700, height: 500 });
    p1.el.getBoundingClientRect = () => ({ left: 10, top: 40, width: 700, height: 500 });
    const backCard2 = host.querySelector('.seam-deck-back[data-pane-id="%2"]');
    backCard2.getBoundingClientRect = () => ({ left: 28, top: 16, width: 664, height: 480 });
    const before = captureFlipRects(host);
    const ghost = captureOutgoingStageGhost(host, { nativeMode: true, nativeTransitions: true });
    renderDeckView({ doc, host, activeEntry: p2, bgEntries: [p1, p3], viewportWidth: 900, getStatus: () => 'idle' });
    p2.el.getBoundingClientRect = () => ({ left: 10, top: 40, width: 700, height: 500 });
    const nativeDeck = computeNativeStageTransition(host, before, { nativeTransitions: true, outgoingGhost: ghost });
    expect(nativeDeck).toMatchObject({
      durationMs: 340,
      incoming: [expect.objectContaining({ paneId: '%2' })],
      outgoing: [expect.objectContaining({ paneId: '%1', opacity: 0 })],
    });
    expect(nativeDeck.incoming[0].dy).toBeLessThan(0);
    dom.window.close();
  });

  it('dispatches native Metal exit/enter window slide transitions across setParked(true/false)', async () => {
    const f = createSessionFixture();
    const posted = [];
    f.win.__anymuxNativeTerminal = true;
    f.win.__anymuxNativeTerminalTransitions = true;
    f.win.webkit = {
      messageHandlers: {
        anymuxNativeTerminal: { postMessage: (msg) => posted.push(msg) },
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const openMsg = posted.find((m) => m.action === 'open');
      f.win.__anymuxNativeTerminalEvent({ id: openMsg.id, type: 'open' });
      const ws = session.ws;
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      emitLayout(ws, { zoomed: true, activePaneId: '%1' });

      f.host.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1000, height: 680 });
      session.viewport.getBoundingClientRect = () => ({ x: 60, y: 40, left: 60, top: 40, width: 940, height: 640 });
      const p1 = session.panes.get('%1');
      p1.nativePlaceholder.getBoundingClientRect = () => ({ x: 68, y: 78, left: 68, top: 78, width: 700, height: 590 });

      const animCalls = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      let lastAnimHandle = null;
      f.win.HTMLElement.prototype.animate = function mockAnimate(kf, opt) {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        lastAnimHandle = handle;
        animCalls.push({ el: this, kf, opt, handle });
        return handle;
      };

      // Parking with exitTransition dispatches non-blocked outgoing slide and clears queued timer
      session._scheduleNativeGeometry();
      expect(session.nativeGeometryTimer).not.toBeNull();
      posted.length = 0;
      session.setParked(true, { exitTransition: { dir: 1 } });
      expect(session.nativeGeometryTimer).toBeNull();
      const exitGeo = posted.filter((m) => m.action === 'geometry');
      expect(exitGeo).toHaveLength(1);
      expect(exitGeo[0]).toMatchObject({
        blocked: false,
        obscured: false,
        transition: {
          durationMs: 260,
          stageClip: { x: 60, y: 40, width: 940, height: 640 },
          incoming: [],
          outgoing: [expect.objectContaining({ paneId: '%1', dx: 0, dy: -18, scale: 0.985, opacity: 0 })],
        },
      });
      expect(exitGeo[0].panes.every((p) => p.visible === false)).toBe(true);

      // Unparking with enterTransition seeds _flipRestBox, dispatches incoming slide, and animates treeHost
      posted.length = 0;
      animCalls.length = 0;
      session.setParked(false, { enterTransition: { dir: -1 } });
      const enterGeo = posted.filter((m) => m.action === 'geometry');
      expect(enterGeo).toHaveLength(1);
      expect(enterGeo[0]).toMatchObject({
        blocked: false,
        obscured: false,
        transition: {
          durationMs: 220,
          stageClip: { x: 60, y: 40, width: 940, height: 640 },
          incoming: [expect.objectContaining({ paneId: '%1', dx: 0, dy: -20, scale: 0.985, opacity: 0.18 })],
          outgoing: [],
        },
      });
      expect(p1.nativePlaceholder._flipRestBox).toBeDefined();
      expect(animCalls.some((c) => c.el === session.treeHost && c.opt?.duration === 220)).toBe(true);

      lastAnimHandle?.onfinish?.();
      expect(p1.nativePlaceholder._flipRestBox).toBeUndefined();
      f.win.HTMLElement.prototype.animate = origAnimate;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('cold-mounts requested initialPaneId without flashing panes[0], keeps MRU left pane above cold idle panes, and settles background promotions', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const statuses = { '%1': 'idle', '%2': 'idle', '%3': 'idle', '%4': 'working' };
    f.win.AgentStatus = {
      getPane: (_sid, pid) => ({ status: statuses[pid] || 'idle', updatedAt: 1000 }),
    };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      stageGroup: { type: 'pane', paneId: '%1' },
      hasSavedStageView: true,
      initialPaneId: '%3',
    });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });

      // Server reports %1 active while initialPaneId requested %3 -> stage renders %3 on first layout without flashing %1
      ws.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: true,
        activePaneId: '%1',
        layoutString: '120x36,0,0{30x36,0,0,1,30x36,31,0,2,30x36,62,0,3,27x36,93,0,4}',
        tree: {
          type: 'split', dir: 'row', children: [
            { type: 'pane', id: '%1', index: 0, width: 30, height: 36 },
            { type: 'pane', id: '%2', index: 1, width: 30, height: 36 },
            { type: 'pane', id: '%3', index: 2, width: 30, height: 36 },
            { type: 'pane', id: '%4', index: 3, width: 27, height: 36 },
          ],
        },
        panes: [
          { id: '%1', index: 0, active: true, command: 'agy', width: 30, height: 36 },
          { id: '%2', index: 1, active: false, command: 'agy', width: 30, height: 36 },
          { id: '%3', index: 2, active: false, command: 'agy', width: 30, height: 36 },
          { id: '%4', index: 3, active: false, command: 'agy', width: 27, height: 36 },
        ],
      }) });

      expect(session.activePaneId).toBe('%3');
      expect(f.host.querySelector('.seam-cockpit-stage .seam-pane')?.dataset.paneId).toBe('%3');
      expect(ws.sent.some((m) => m.type === 'zoom-pane' && m.paneId === '%3' && m.zoomed === true)).toBe(true);

      // Hydrate all panes so session becomes live
      for (const pid of ['%1', '%2', '%3', '%4']) {
        ws.onmessage({ data: encodeSnapshotBinary({ paneId: pid, seq: 1, cols: 120, rows: 36, text: 'ready ' + pid }) });
      }
      expect(session.status).toBe('live');

      // Switch to %2 -> active %2 card stays highlighted in wing while just-left %3 receives freshest MRU stamp right under working %4 and above untouched idle %1
      session.selectPane('%2');
      const wingOrderAfterSwitch = [...f.host.querySelectorAll('.seam-wing-card[data-pane-id]')].map((n) => n.dataset.paneId);
      expect(wingOrderAfterSwitch).toEqual(['%4', '%2', '%3', '%1']);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"]')?.classList.contains('is-active')).toBe(true);

      // Background pane %1 starts working -> held for 3s, then auto-promotes above %3 via _wingSettleTimer (index 0 < index 3 among zero-MRU working panes)
      statuses['%1'] = 'working';
      session._refreshSpatialCards();
      expect([...f.host.querySelectorAll('.seam-wing-card[data-pane-id]')].map((n) => n.dataset.paneId)).toEqual(['%4', '%2', '%3', '%1']);

      await vi.advanceTimersByTimeAsync(3100);
      expect([...f.host.querySelectorAll('.seam-wing-card[data-pane-id]')].map((n) => n.dataset.paneId)).toEqual(['%1', '%4', '%2', '%3']);
    } finally {
      vi.useRealTimers();
      session.dispose();
      f.close();
    }
  });

  it('orders the just-left stage card immediately on hovered wing clicks without waiting for pointerleave or 3s settle', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const statuses = { '%1': 'idle', '%2': 'idle', '%3': 'idle', '%4': 'working' };
    f.win.AgentStatus = {
      getPane: (_sid, pid) => ({ status: statuses[pid] || 'idle', updatedAt: 1000 }),
    };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
    });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      ws.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: true,
        activePaneId: '%1',
        layoutString: '120x36,0,0{30x36,0,0,1,30x36,31,0,2,30x36,62,0,3,27x36,93,0,4}',
        tree: {
          type: 'split', dir: 'row', children: [
            { type: 'pane', id: '%1', index: 0, width: 30, height: 36 },
            { type: 'pane', id: '%2', index: 1, width: 30, height: 36 },
            { type: 'pane', id: '%3', index: 2, width: 30, height: 36 },
            { type: 'pane', id: '%4', index: 3, width: 27, height: 36 },
          ],
        },
        panes: [
          { id: '%1', index: 0, active: true, command: 'agy', width: 30, height: 36 },
          { id: '%2', index: 1, active: false, command: 'agy', width: 30, height: 36 },
          { id: '%3', index: 2, active: false, command: 'agy', width: 30, height: 36 },
          { id: '%4', index: 3, active: false, command: 'agy', width: 27, height: 36 },
        ],
      }) });
      for (const pid of ['%1', '%2', '%3', '%4']) {
        ws.onmessage({ data: encodeSnapshotBinary({ paneId: pid, seq: 1, cols: 120, rows: 36, text: 'ready ' + pid }) });
      }

      const wingOrder = () => [...f.host.querySelectorAll('.seam-wing-card[data-pane-id]')].map((n) => n.dataset.paneId);
      expect(wingOrder()).toEqual(['%4', '%1', '%2', '%3']);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%1"]')?.classList.contains('is-active')).toBe(true);

      // Simulate user hovering into the right wing before clicking %3
      const wing = f.host.querySelector('.seam-cockpit-wing');
      wing.dispatchEvent(new f.win.Event('pointerenter'));
      expect(session._wingHoverFrozen).toBe(true);

      // Click wing card %3 while frozen -> %1 leaves stage and lands IMMEDIATELY in MRU slot, %3 stays highlighted as active
      f.host.querySelector('.seam-wing-card[data-pane-id="%3"]').click();
      expect(session.activePaneId).toBe('%3');
      expect(wingOrder()).toEqual(['%4', '%3', '%1', '%2']);
      expect(f.host.querySelector('.seam-wing-card[data-pane-id="%3"]')?.classList.contains('is-active')).toBe(true);
      expect(session._wingHoverFrozen).toBe(true);

      // Passive background change while still hovered stays frozen
      statuses['%2'] = 'working';
      session._refreshSpatialCards();
      expect(wingOrder()).toEqual(['%4', '%3', '%1', '%2']);

      // Pointer leaves wing -> reverts %1/%2 settled state with zero jump for %1; only passive %2 promotion waits 3s
      wing.dispatchEvent(new f.win.Event('pointerleave'));
      expect(session._wingHoverFrozen).toBe(false);
      expect(wingOrder()).toEqual(['%4', '%3', '%1', '%2']);
      await vi.advanceTimersByTimeAsync(3100);
      expect(wingOrder()).toEqual(['%2', '%4', '%3', '%1']);
    } finally {
      vi.useRealTimers();
      session.dispose();
      f.close();
    }
  });

  it('defers passive agent/summary wing DOM rebuilds while hovered and resets hover freeze on setParked(true)', async () => {
    const f = createSessionFixture();
    const threePanes = [
      { id: '%1', index: 0, active: true, command: 'agy', width: 40, height: 36 },
      { id: '%2', index: 1, active: false, command: 'agy', width: 40, height: 36 },
      { id: '%3', index: 2, active: false, command: 'agy', width: 40, height: 36 },
    ];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
    });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 36,
        zoomed: true,
        activePaneId: '%1',
        layoutString: 'mock-hover-freeze',
        tree: { type: 'split', dir: 'row', width: 120, height: 36, children: threePanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })) },
        panes: threePanes,
      }) });
      for (const pid of ['%1', '%2', '%3']) {
        ws.onmessage({ data: encodeSnapshotBinary({ paneId: pid, seq: 1, cols: 120, rows: 36, text: 'ready ' + pid }) });
      }

      const wing = f.host.querySelector('.seam-cockpit-wing');
      expect(wing).not.toBeNull();
      const card2Before = wing.querySelector('.seam-wing-card[data-pane-id="%2"]');
      let rebuilds = 0;
      f.win.PerfTelemetry = {
        schedulePatch: (hostEl) => {
          if (hostEl === session.treeHost) rebuilds += 1;
        },
      };

      // Hover wing -> passive agent-status-changed and pane-summary must NOT rebuild DOM under the pointer
      wing.dispatchEvent(new f.win.Event('pointerenter'));
      expect(session._wingHoverFrozen).toBe(true);

      f.win.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));
      ws.onmessage({ data: JSON.stringify({
        type: 'pane-summary',
        summaries: { '%2': { text: 'deferred-while-hovered', kindHint: 'output', updatedAt: Date.now() } },
      }) });
      expect(rebuilds).toBe(0);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%2"]')).toBe(card2Before);

      // Leaving wing flushes the deferred summary
      wing.dispatchEvent(new f.win.Event('pointerleave'));
      expect(session._wingHoverFrozen).toBe(false);
      expect(rebuilds).toBe(1);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%2"]')?.textContent || '').toContain('deferred-while-hovered');

      // Parking while hovered clears _wingHoverFrozen and queues refresh for foreground return
      rebuilds = 0;
      wing.dispatchEvent(new f.win.Event('pointerenter'));
      expect(session._wingHoverFrozen).toBe(true);
      session.setParked(true);
      expect(session._wingHoverFrozen).toBe(false);
      expect(session._dirtySpatialCardsWhileParked).toBe(true);

      ws.onmessage({ data: JSON.stringify({
        type: 'pane-summary',
        summaries: { '%3': { text: 'updated-after-park', kindHint: 'output', updatedAt: Date.now() } },
      }) });
      expect(rebuilds).toBe(0);

      session.setParked(false);
      expect(rebuilds).toBe(1);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%3"]')?.textContent || '').toContain('updated-after-park');
    } finally {
      session.dispose();
      f.close();
    }
  });
});

describe('stage-view runtime performance & focus/listener hygiene', () => {
  it('batches ribbon updatePerspective() geometry reads before style writes', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('stage');
    const entries = [
      makeMockEntry(doc, '%1', 0, 'one'),
      makeMockEntry(doc, '%2', 1, 'two'),
      makeMockEntry(doc, '%3', 2, 'three'),
    ];

    renderRibbonView({
      doc,
      host,
      entries,
      activePaneId: '%2',
      ribbonWidthPct: 72,
      nativeMode: false,
      getStatus: () => 'idle',
      onSelect: vi.fn(),
    });

    const track = host.querySelector('.seam-ribbon-track');
    const cols = [...host.querySelectorAll('.seam-ribbon-col[data-pane-id]')];
    const rects = [
      { left: -420, width: 400 },
      { left: 250, width: 400 },
      { left: 920, width: 400 },
    ];
    const ops = [];
    track.getBoundingClientRect = () => ({ left: 0, width: 900 });
    cols.forEach((col, i) => {
      col.getBoundingClientRect = () => {
        ops.push('read:' + col.dataset.paneId);
        return rects[i];
      };
      const origSetProperty = col.style.setProperty.bind(col.style);
      const trackProp = (prop) => {
        let cur = '';
        Object.defineProperty(col.style, prop, {
          configurable: true,
          get: () => cur,
          set: (val) => {
            cur = String(val);
            ops.push('write:' + col.dataset.paneId + ':' + prop);
            origSetProperty(prop, cur);
          },
        });
      };
      trackProp('transform');
      trackProp('opacity');
    });

    focusRibbonPane(host, '%2', { smooth: false });

    const lastReadIdx = ops.reduce((acc, op, idx) => (op.startsWith('read:') ? idx : acc), -1);
    const firstWriteIdx = ops.findIndex((op) => op.startsWith('write:'));
    expect(lastReadIdx).toBe(2);
    expect(firstWriteIdx).toBe(3);
    expect(lastReadIdx).toBeLessThan(firstWriteIdx);
    expect(cols[1].style.transform).toBe('none');
    expect(cols[1].style.opacity).toBe('1');
    expect(cols[0].style.transform).toContain('rotateY(');
    expect(Number(cols[0].style.opacity)).toBeLessThan(1);
    expect(cols[2].style.transform).toContain('rotateY(');
    expect(Number(cols[2].style.opacity)).toBeLessThan(1);
    dom.window.close();
  });

  it('preserves wing scrollTop and keyboard focus across refreshWingContainer() updates', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('stage');
    const activeEntry = makeMockEntry(doc, '%1', 0, 'main');
    const e2 = makeMockEntry(doc, '%2', 1, 'claude');
    const e3 = makeMockEntry(doc, '%3', 2, 'codex');
    const e4 = makeMockEntry(doc, '%4', 3, 'tests');

    let statusByPane = { '%2': 'working', '%3': 'idle', '%4': 'done' };
    renderCockpitView({
      doc,
      host,
      activeEntry,
      bgEntries: [e2, e3, e4],
      cockpitLayout: 'right',
      edgeOpen: false,
      getStatus: (e) => statusByPane[e.paneId] || 'idle',
      onSelect: vi.fn(),
      onSplitIn: vi.fn(),
      onClosePane: vi.fn(),
      onAddPane: vi.fn(),
    });

    const wing = host.querySelector('.seam-cockpit-wing');
    // Simulate real browser scroll clamping when replaceChildren() empties the scroll container.
    const origReplaceChildren = wing.replaceChildren.bind(wing);
    wing.replaceChildren = (...nodes) => {
      if (nodes.length === 0) wing.scrollTop = 0;
      return origReplaceChildren(...nodes);
    };

    const focusSpy = vi.spyOn(win.HTMLElement.prototype, 'focus');

    // 1. Focused wing card preserves both scrollTop and focus with { preventScroll: true }
    wing.scrollTop = 180;
    const prevCard3 = wing.querySelector('.seam-wing-card[data-pane-id="%3"]');
    prevCard3.focus();
    focusSpy.mockClear();

    statusByPane = { '%2': 'working', '%3': 'needs_you', '%4': 'done' };
    refreshWingContainer(host, { bgEntries: [e2, e3, e4] });

    const nextCard3 = wing.querySelector('.seam-wing-card[data-pane-id="%3"]');
    expect(nextCard3).not.toBe(prevCard3);
    expect(wing.scrollTop).toBe(180);
    expect(doc.activeElement).toBe(nextCard3);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 2. Focused action button inside an unchanged wing card preserves DOM identity and focus;
    // when the card changes, focus restores to the rebuilt action button with { preventScroll: true }
    wing.scrollTop = 215;
    const prevSplitBtn = wing.querySelector('.seam-wing-card[data-pane-id="%2"] button[data-wing-action="split-right"]');
    prevSplitBtn.focus();
    focusSpy.mockClear();

    refreshWingContainer(host, { bgEntries: [e2, e3, e4] });

    const reusedSplitBtn = wing.querySelector('.seam-wing-card[data-pane-id="%2"] button[data-wing-action="split-right"]');
    expect(reusedSplitBtn).toBe(prevSplitBtn);
    expect(wing.scrollTop).toBe(215);
    expect(doc.activeElement).toBe(reusedSplitBtn);

    statusByPane = { '%2': 'done', '%3': 'needs_you', '%4': 'done' };
    refreshWingContainer(host, { bgEntries: [e2, e3, e4] });

    const nextSplitBtn = wing.querySelector('.seam-wing-card[data-pane-id="%2"] button[data-wing-action="split-right"]');
    expect(nextSplitBtn).not.toBe(prevSplitBtn);
    expect(wing.scrollTop).toBe(215);
    expect(doc.activeElement).toBe(nextSplitBtn);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 3. Focused member row inside a group wing card restores focus and scrollTop
    const groupItem = {
      kind: 'group',
      groupModel: {
        groupId: 'grp-1',
        title: 'Group 1',
        status: 'working',
        isImplicit: false,
        canDissolve: true,
        hasTeam: false,
        hasNeedsYou: false,
        memberCount: 2,
        minimapRects: [],
        visibleMembers: [
          { key: 'pane:%2', kind: 'pane', paneId: '%2', title: 'claude', status: 'working', excerpt: 'editing' },
          { key: 'pane:%3', kind: 'pane', paneId: '%3', title: 'codex', status: 'done', excerpt: 'ok' },
        ],
        overflowCount: 0,
      },
    };
    refreshWingContainer(host, { wingItems: [groupItem], onDissolveGroup: vi.fn() });
    wing.scrollTop = 124;
    const prevMemberRow = wing.querySelector('.seam-wing-card[data-group-id="grp-1"] .seam-group-member-row[data-pane-id="%3"]');
    prevMemberRow.focus();
    focusSpy.mockClear();

    refreshWingContainer(host, { wingItems: [groupItem] });

    const nextMemberRow = wing.querySelector('.seam-wing-card[data-group-id="grp-1"] .seam-group-member-row[data-pane-id="%3"]');
    expect(nextMemberRow).not.toBe(prevMemberRow);
    expect(wing.scrollTop).toBe(124);
    expect(doc.activeElement).toBe(nextMemberRow);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 4. Focus inside the active stage is never stolen by wing refreshes
    activeEntry.el.tabIndex = 0;
    activeEntry.el.focus();
    refreshWingContainer(host, { wingItems: [groupItem] });
    expect(doc.activeElement).toBe(activeEntry.el);

    dom.window.close();
  });

  it('detaches workplane drag and pan global listeners on window blur and DOM disconnect', () => {
    const dom = new JSDOM('<div id="stage"></div>');
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('stage');
    const entries = [
      makeMockEntry(doc, '%1', 0, 'one'),
      makeMockEntry(doc, '%2', 1, 'two'),
    ];
    const workplaneState = { panX: 10, panY: 20, zoom: 1, positions: new Map() };

    renderWorkplaneView({
      doc,
      host,
      entries,
      activePaneId: '%1',
      workplaneState,
      getStatus: () => 'idle',
      onZoomPane: vi.fn(),
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
      teamWorkers: [{ id: 'w-1', name: 'worker-1', parent_pane_id: '%1', state: 'running' }],
    });

    const sheet1 = host.querySelector('.seam-wp-sheet[data-pane-id="%1"]');
    const sheet2 = host.querySelector('.seam-wp-sheet[data-pane-id="%2"]');
    const workerSheet = host.querySelector('.seam-wp-sheet[data-worker-id="w-1"]');
    const viewport = host.querySelector('.seam-workplane-viewport');

    const activeListeners = new Map();
    const trackTarget = (target, prefix, types) => {
      const origAdd = target.addEventListener.bind(target);
      const origRemove = target.removeEventListener.bind(target);
      target.addEventListener = (type, fn, opts) => {
        if (types.includes(type)) {
          const key = prefix + ':' + type;
          if (!activeListeners.has(key)) activeListeners.set(key, new Set());
          activeListeners.get(key).add(fn);
        }
        return origAdd(type, fn, opts);
      };
      target.removeEventListener = (type, fn, opts) => {
        activeListeners.get(prefix + ':' + type)?.delete(fn);
        return origRemove(type, fn, opts);
      };
    };
    trackTarget(win, 'win', ['mousemove', 'mouseup', 'blur']);
    trackTarget(doc, 'doc', ['visibilitychange']);
    const countDragListeners = () => [...activeListeners.values()].reduce((sum, set) => sum + set.size, 0);

    // 1. Pane sheet drag cleaned up on window blur
    const pos1 = workplaneState.positions.get('%1');
    const startX1 = pos1.x;
    const startY1 = pos1.y;
    sheet1.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 100, clientY: 100, button: 0, bubbles: true }));
    expect(countDragListeners()).toBe(4);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 140, clientY: 130 }));
    expect(pos1).toEqual({ x: startX1 + 40, y: startY1 + 30 });

    win.dispatchEvent(new win.Event('blur'));
    expect(countDragListeners()).toBe(0);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 300, clientY: 300 }));
    expect(pos1).toEqual({ x: startX1 + 40, y: startY1 + 30 });

    // 2. Team worker sheet drag cleaned up on window blur
    const workerPos = workplaneState.positions.get('worker:w-1');
    const wStartX = workerPos.x;
    const wStartY = workerPos.y;
    workerSheet.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 200, clientY: 200, button: 0, bubbles: true }));
    expect(countDragListeners()).toBe(4);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 225, clientY: 215 }));
    expect(workerPos).toEqual({ x: wStartX + 25, y: wStartY + 15 });

    win.dispatchEvent(new win.Event('blur'));
    expect(countDragListeners()).toBe(0);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 400, clientY: 400 }));
    expect(workerPos).toEqual({ x: wStartX + 25, y: wStartY + 15 });

    // 3. Workplane viewport pan cleaned up on window blur
    viewport.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 50, clientY: 50, button: 0, bubbles: true }));
    expect(countDragListeners()).toBe(4);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 80, clientY: 70 }));
    expect(workplaneState.panX).toBe(40);
    expect(workplaneState.panY).toBe(40);

    win.dispatchEvent(new win.Event('blur'));
    expect(countDragListeners()).toBe(0);

    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 200, clientY: 200 }));
    expect(workplaneState.panX).toBe(40);
    expect(workplaneState.panY).toBe(40);

    // 4. Target sheet disconnected from DOM mid-drag detaches global listeners on next move
    const pos2 = workplaneState.positions.get('%2');
    const startX2 = pos2.x;
    const startY2 = pos2.y;
    sheet2.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 100, clientY: 100, button: 0, bubbles: true }));
    expect(countDragListeners()).toBe(4);

    host.replaceChildren();
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 260, clientY: 240 }));
    expect(countDragListeners()).toBe(0);
    expect(pos2).toEqual({ x: startX2, y: startY2 });

    dom.window.close();
  });
});

describe('active cockpit wing card & group highlighting + FLIP role isolation', () => {
  it('keeps active wing card & split group highlighted across layouts, hides self-split/drag, and collapses 1-of-1/deck cleanly', async () => {
    const f = createSessionFixture();
    f.win.ContextMenu = { open: vi.fn() };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });

      // 1. Right cockpit wing keeps active %1 highlighted with no split-into-self actions, while allowing cross-window drag
      const activeCard1 = f.host.querySelector('.seam-wing-card[data-pane-id="%1"]');
      expect(activeCard1).not.toBeNull();
      expect(activeCard1.classList.contains('is-active')).toBe(true);
      expect(activeCard1.getAttribute('aria-current')).toBe('true');
      expect(activeCard1.draggable).toBe(true);
      expect(activeCard1.querySelector('[data-wing-action="split-right"]')).toBeNull();
      expect(activeCard1.querySelector('[data-wing-action="split-bottom"]')).toBeNull();
      expect(activeCard1.querySelector('[data-wing-action="close"]')).not.toBeNull();

      // Context menu on active solo wing card omits switch-to-stage / split actions
      activeCard1.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const soloMenuIds = f.win.ContextMenu.open.mock.calls.at(-1)[0].items.map((it) => it.id).filter(Boolean);
      expect(soloMenuIds).toEqual(['close']);

      // Background card still has split actions and drag enabled
      const bgCard2 = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      expect(bgCard2.classList.contains('is-active')).toBe(false);
      expect(bgCard2.draggable).toBe(true);
      expect(bgCard2.querySelector('[data-wing-action="split-right"]')).not.toBeNull();

      // Left & Edge layouts highlight active card/segment too
      session.setCockpitLayout('left');
      expect(f.host.querySelector('.seam-cockpit-layout.wing-left .seam-wing-card[data-pane-id="%1"]')?.classList.contains('is-active')).toBe(true);
      session.setCockpitLayout('edge');
      const activeSeg = f.host.querySelector('.seam-edge-seg[data-pane-id="%1"]');
      expect(activeSeg?.classList.contains('is-active')).toBe(true);
      expect(activeSeg?.getAttribute('aria-current')).toBe('true');
      session.setCockpitLayout('right');

      // 2. Splitting %2 into stage renders an active split group card in the wing with focused member row .is-active
      expect(session.splitPaneIntoStage('%2', 'right')).toBe(true);
      const gid = session.activeStageGroupId;
      const activeGroupCard = f.host.querySelector(`.seam-wing-card.is-pane-group.is-active[data-group-id="${gid}"]`);
      expect(activeGroupCard).not.toBeNull();
      expect(activeGroupCard.getAttribute('aria-current')).toBe('true');
      expect(activeGroupCard.querySelector('.seam-group-member-row[data-pane-id="%2"]')?.classList.contains('is-active')).toBe(true);
      expect(activeGroupCard.querySelector('.seam-group-member-row[data-pane-id="%1"]')?.classList.contains('is-active')).toBe(false);

      // Clicking unfocused member row %1 focuses %1 on stage and moves row highlight to %1
      activeGroupCard.querySelector('.seam-group-member-row[data-pane-id="%1"]').click();
      expect(session.activePaneId).toBe('%1');
      expect(f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${gid}"] .seam-group-member-row[data-pane-id="%1"]`)?.classList.contains('is-active')).toBe(true);

      // Context menu on active group card omits "打开窗格组"
      f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${gid}"]`)
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const groupMenuIds = f.win.ContextMenu.open.mock.calls.at(-1)[0].items.map((it) => it.id).filter(Boolean);
      expect(groupMenuIds).not.toContain('select-group');
      expect(groupMenuIds).toContain('dissolve-group');

      // Deck mode still never duplicates front panes in .seam-deck-back
      session.setStageMode('deck');
      expect(f.host.querySelectorAll('.seam-deck-back')).toHaveLength(1);
      expect(f.host.querySelector('.seam-deck-back')?.dataset.paneId).toBe('%3');
      session.setStageMode('cockpit');

      // Splitting the last background pane %3 onto stage (all 3 panes staged, 0 background) collapses the wing cleanly
      expect(session.splitPaneIntoStage('%3', 'bottom', '%2')).toBe(true);
      expect(f.host.querySelector('.seam-cockpit-wing')).toBeNull();
      expect(f.host.querySelector('.seam-wing-add-rail')).not.toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('scopes FLIP rects by role so both-wing active cards never overwrite stage rects or falsely fly in on switch', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit', cockpitLayout: 'both' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });
      expect(f.host.querySelectorAll('.seam-cockpit-wing')).toHaveLength(2);

      // Simulate DOM rects in both-wing layout (where leftWing appears before .seam-cockpit-stage in DOM)
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 260, top: 8, width: 700, height: 660 });
      for (const pid of ['%1', '%2', '%3']) {
        const paneEl = session.panes.get(pid).el;
        paneEl.getBoundingClientRect = () => ({ left: 260, top: 8, width: 700, height: 660 });
      }
      f.host.querySelectorAll('.seam-cockpit-wing [data-flip-id]').forEach((card, idx) => {
        const isLeft = Boolean(card.closest('.wing-side-left'));
        card.getBoundingClientRect = () => ({ left: isLeft ? 8 : 980, top: 12 + idx * 90, width: 220, height: 80 });
      });

      const animCalls = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate(keyframes, options) {
        const handle = { cancelled: false, onfinish: null, oncancel: null, cancel() { this.cancelled = true; } };
        animCalls.push({ el: this, role: this.dataset?.flipRole || '', flipId: this.dataset?.flipId || '', keyframes, options, handle });
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      // Before switching, verify captureFlipRects keeps stage rect on unscoped key AND wing rect on wing: key
      const captured = captureFlipRects(f.host);
      expect(captured.get('seam-pane-%1')?.role).toBe('stage');
      expect(captured.get('wing:seam-pane-%1')?.role).toBe('wing');
      expect(captured.get('seam-pane-%2')?.role).toBe('wing');

      // Switch %1 -> %2: %2 enters stage smoothly, while active wing card %1 must NOT trigger cross-role fly-in (scale(0.95) / cxDiff slide-in from stage)
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').click();
      const wingEntryCalls = animCalls.filter((c) => c.role === 'wing' && c.keyframes?.some((kf) => typeof kf.opacity === 'number' && kf.opacity < 1));
      expect(wingEntryCalls).toHaveLength(0);
      const stageEntryCalls = animCalls.filter((c) => (c.role === 'stage' || c.role === 'main') && c.flipId === 'seam-pane-%2');
      expect(stageEntryCalls.length).toBeGreaterThanOrEqual(1);

      animCalls.forEach(({ handle }) => handle.onfinish?.());
      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('defers WebglAddon construction on a lazy active pane during active FLIP until after onfinish, and readContainerClientSize prefers untransformed clientWidth/clientHeight', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const webglConstructed = [];
    f.win.WebglAddon = {
      WebglAddon: class MockWebglAddon {
        constructor() {
          webglConstructed.push(Date.now());
        }
        onContextLoss() {}
        dispose() {}
      },
    };
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });
      vi.advanceTimersByTime(50);
      webglConstructed.length = 0;

      // %2 is currently a lazy wing pane (no terminal renderer yet).
      expect(session.panes.get('%2').term).toBeNull();

      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.panes.get('%1').el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.panes.get('%2').el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      const animHandles = [];
      const origAnimate = f.win.HTMLElement.prototype.animate;
      const origGetAnimations = f.win.HTMLElement.prototype.getAnimations;
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        animHandles.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      // Switching to lazy %2 starts FLIP: _ensurePaneRenderer must NOT construct WebglAddon synchronously mid-FLIP.
      session.selectPane('%2');
      expect(session.panes.get('%2').term).not.toBeNull();
      expect(animHandles.length).toBeGreaterThan(0);
      expect(webglConstructed).toHaveLength(0);

      // Once FLIP finishes (onfinish), _scheduleWebglAddons reschedules immediately and constructs WebglAddon.
      animHandles.forEach((h) => h.onfinish?.());
      await vi.advanceTimersByTimeAsync(16);
      expect(webglConstructed.length).toBeGreaterThanOrEqual(1);

      f.win.HTMLElement.prototype.animate = origAnimate;
      f.win.HTMLElement.prototype.getAnimations = origGetAnimations;

      // Verify readContainerClientSize prefers untransformed clientWidth/clientHeight over scaled getBoundingClientRect()
      expect(readContainerClientSize({
        clientWidth: 960,
        clientHeight: 640,
        getBoundingClientRect: () => ({ width: 480, height: 320 }),
      })).toEqual({ width: 960, height: 640 });
      // Falls back to getBoundingClientRect when clientWidth/clientHeight are zeroed (JSDOM stubs)
      expect(readContainerClientSize({
        clientWidth: 0,
        clientHeight: 0,
        getBoundingClientRect: () => ({ width: 816, height: 520 }),
      })).toEqual({ width: 816, height: 520 });
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('defers cockpit mid-FLIP layout resize and size-changed snapshots until FLIP settles', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: false, activePaneId: '%1' });
      // Switch to %2 once so %2 is already everHydrated before testing a mid-FLIP resize + size-changed snapshot
      session.selectPane('%2');
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 2, cols: 40, rows: 36, text: 'pane2' }) });
      const p2 = session.panes.get('%2');
      expect(p2.everHydrated).toBe(true);
      session.selectPane('%1');

      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.panes.get('%1').el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      p2.el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });

      const animHandles = [];
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        animHandles.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      session.selectPane('%2');
      expect(animHandles.length).toBeGreaterThan(0);
      expect(p2.term.cols).toBe(40);

      const resizeSpy = vi.spyOn(p2.term, 'resize');
      ws.onmessage({ data: JSON.stringify({
        type: 'layout',
        windowCols: 120,
        windowRows: 42,
        zoomed: true,
        activePaneId: '%2',
        layoutString: 'mock-zoom',
        tree: {
          type: 'split', dir: 'row', children: [
            { type: 'pane', id: '%1', index: 0, width: 40, height: 36 },
            { type: 'pane', id: '%2', index: 1, width: 120, height: 42 },
            { type: 'pane', id: '%3', index: 2, width: 38, height: 36 },
          ],
        },
        panes: [
          { id: '%1', index: 0, active: false, command: 'claude', width: 40, height: 36 },
          { id: '%2', index: 1, active: true, command: 'codex', width: 120, height: 42 },
          { id: '%3', index: 2, active: false, command: 'npm', width: 38, height: 36 },
        ],
      }) });
      expect(resizeSpy).not.toHaveBeenCalled();
      expect(p2._flipDeferredResize).toEqual({ cols: 120, rows: 42 });

      // Size-changed snapshot during active FLIP is also deferred without resetting/resizing mid-animation
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 3, cols: 120, rows: 42, text: 'zoomed-p2' }) });
      expect(resizeSpy).not.toHaveBeenCalled();
      expect(p2._flipDeferredSnapshot).toBeTruthy();

      animHandles.forEach((h) => h.onfinish?.());
      expect(p2._flipDeferredSnapshot).toBeNull();
      expect(p2._flipDeferredResize).toBeNull();
      expect(resizeSpy).toHaveBeenCalledWith(120, 42);
      expect(new TextDecoder().decode(p2.term.writes.at(-1))).toContain('zoomed-p2');
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('defers _becameReady fit() during active FLIP and runs it once FLIP settles', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: false, activePaneId: '%1' });
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.panes.get('%1').el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      session.panes.get('%2').el.getBoundingClientRect = () => ({ left: 8, top: 8, width: 700, height: 660 });
      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]').getBoundingClientRect = () => ({ left: 730, top: 12, width: 220, height: 100 });
      const animHandles = [];
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        animHandles.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      session.selectPane('%2');
      expect(animHandles.length).toBeGreaterThan(0);
      const fitSpy = vi.spyOn(session, 'fit');
      session._becameReady();
      expect(fitSpy).not.toHaveBeenCalled();

      animHandles.forEach((h) => h.onfinish?.());
      expect(fitSpy).toHaveBeenCalledTimes(1);
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('reads cockpit wing scrollTop before mutating stage DOM on renderCockpitView', () => {
    const f = createSessionFixture();
    const doc = f.win.document;
    const { host } = f;
    try {
      const p1 = { paneId: '%1', el: doc.createElement('div'), meta: { index: 0, command: 'zsh' } };
      const p2 = { paneId: '%2', el: doc.createElement('div'), meta: { index: 1, command: 'node' } };
      renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2], wingItems: [p2], cockpitLayout: 'right' });
      const stage = host.querySelector('.seam-cockpit-stage');
      const wing = host.querySelector('.seam-cockpit-wing');
      const events = [];
      const origReplace = stage.replaceChildren.bind(stage);
      stage.replaceChildren = (...args) => { events.push('stage.replaceChildren'); return origReplace(...args); };
      let st = 42;
      Object.defineProperty(wing, 'scrollTop', {
        configurable: true,
        get() { events.push('wing.getScrollTop'); return st; },
        set(v) { events.push(`wing.setScrollTop:${v}`); st = v; },
      });
      renderCockpitView({ doc, host, activeEntry: p2, bgEntries: [p1], wingItems: [p1], cockpitLayout: 'right', _skipWingFlip: true });
      const getIdx = events.indexOf('wing.getScrollTop');
      const replaceIdx = events.indexOf('stage.replaceChildren');
      expect(getIdx).toBeGreaterThanOrEqual(0);
      expect(getIdx).toBeLessThan(replaceIdx);
      expect(events).toContain('wing.setScrollTop:42');
    } finally {
      f.close();
    }
  });

  it('holds WebKit stage-swap FLIP animations paused until the second rAF and skips holding on Chromium or hidden documents', () => {
    const runCase = ({ webkit, ua, flushEarly = false, hidden = false }) => {
      const f = createSessionFixture();
      const { win, host } = f;
      const doc = win.document;
      try {
        Object.defineProperty(doc, 'hidden', { value: hidden, configurable: true });
        if (webkit) win.webkit = { messageHandlers: {} };
        if (ua) Object.defineProperty(win.navigator, 'userAgent', { value: ua, configurable: true });
        const rafQueue = [];
        win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
        win.cancelAnimationFrame = (id) => { rafQueue[id - 1] = null; };
        const p1 = { paneId: '%1', el: doc.createElement('div'), meta: { index: 0, command: 'zsh' } };
        p1.el.className = 'seam-pane';
        p1.el.dataset.paneId = '%1';
        const p2 = { paneId: '%2', el: doc.createElement('div'), meta: { index: 1, command: 'node' } };
        p2.el.className = 'seam-pane';
        p2.el.dataset.paneId = '%2';
        renderCockpitView({ doc, host, activeEntry: p1, bgEntries: [p2], wingItems: [p2], cockpitLayout: 'right' });
        const stage = host.querySelector('.seam-cockpit-stage');
        const rect = () => ({ left: 0, top: 0, width: 700, height: 600 });
        stage.getBoundingClientRect = rect;
        p1.el.getBoundingClientRect = rect;
        p2.el.getBoundingClientRect = rect;
        const card2 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
        if (card2) card2.getBoundingClientRect = () => ({ left: 720, top: 10, width: 220, height: 100 });
        const before = captureFlipRects(host);
        const ghost = captureOutgoingStageGhost(host, { preserveRealStage: true });
        renderCockpitView({ doc, host, activeEntry: p2, bgEntries: [p1], wingItems: [p1], cockpitLayout: 'right', _skipWingFlip: true });
        const anims = [];
        win.HTMLElement.prototype.animate = function mockAnimate() {
          const handle = {
            playState: 'running',
            onfinish: null,
            oncancel: null,
            pauseCalls: 0,
            playCalls: 0,
            pause() { this.pauseCalls += 1; this.playState = 'paused'; },
            play() { this.playCalls += 1; this.playState = 'running'; },
            cancel() { this.playState = 'idle'; },
          };
          anims.push(handle);
          return handle;
        };
        win.HTMLElement.prototype.getAnimations = () => [];
        playFlip(host, before, { activePaneId: '%2', outgoingGhost: ghost });
        const snap0 = anims.map((a) => ({ pause: a.pauseCalls, play: a.playCalls, state: a.playState }));
        if (flushEarly) {
          flushActiveFlipAnimations(host);
        }
        const first = rafQueue.shift();
        if (typeof first === 'function') first(16);
        const snap1 = anims.map((a) => ({ pause: a.pauseCalls, play: a.playCalls, state: a.playState }));
        const second = rafQueue.shift();
        if (typeof second === 'function') second(48);
        const snap2 = anims.map((a) => ({ pause: a.pauseCalls, play: a.playCalls, state: a.playState }));
        return { count: anims.length, snap0, snap1, snap2 };
      } finally {
        f.close();
      }
    };

    const wk = runCase({ webkit: true });
    expect(wk.count).toBeGreaterThanOrEqual(2);
    expect(wk.snap0.every((a) => a.pause === 1 && a.play === 0 && a.state === 'paused')).toBe(true);
    expect(wk.snap1.every((a) => a.play === 0 && a.state === 'paused')).toBe(true);
    expect(wk.snap2.every((a) => a.play === 1 && a.state === 'running')).toBe(true);

    const wkFlushed = runCase({ webkit: true, flushEarly: true });
    expect(wkFlushed.snap2.every((a) => a.play === 0)).toBe(true);

    const wkHidden = runCase({ webkit: true, hidden: true });
    expect(wkHidden.snap0.every((a) => a.pause === 0 && a.play === 0)).toBe(true);

    const chrome = runCase({
      webkit: false,
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    expect(chrome.count).toBeGreaterThanOrEqual(2);
    expect(chrome.snap0.every((a) => a.pause === 0 && a.play === 0)).toBe(true);
  });

  it('reuses unchanged wing card DOM nodes and add slot across refreshes while updating delegated callbacks', () => {
    const f = createSessionFixture();
    const doc = f.win.document;
    const { host } = f;
    try {
      const e1 = makeMockEntry(doc, '%1', 0, 'alpha');
      const e2 = makeMockEntry(doc, '%2', 1, 'beta');
      const e3 = makeMockEntry(doc, '%3', 2, 'gamma');
      const onSelect1 = vi.fn();
      const onAdd1 = vi.fn();
      renderCockpitView({
        doc,
        host,
        activeEntry: e1,
        bgEntries: [e2, e3],
        cockpitLayout: 'right',
        getStatus: () => 'idle',
        onSelect: onSelect1,
        onAddPane: onAdd1,
      });

      const wing = host.querySelector('.seam-cockpit-wing');
      const card3Before = wing.querySelector('.seam-wing-card[data-pane-id="%3"]');
      const addBefore = wing.querySelector('.seam-wing-add-slot');

      const onSelect2 = vi.fn();
      const onAdd2 = vi.fn();
      refreshWingContainer(host, {
        activeEntry: e2,
        bgEntries: [e1, e3],
        wingItems: [
          { entry: e1, isActive: false },
          { entry: e2, isActive: true },
          { entry: e3, isActive: false },
        ],
        onSelect: onSelect2,
        onAddPane: onAdd2,
      });

      const card3After = wing.querySelector('.seam-wing-card[data-pane-id="%3"]');
      const addAfter = wing.querySelector('.seam-wing-add-slot');
      expect(card3After).toBe(card3Before);
      expect(addAfter).toBe(addBefore);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%2"]').classList.contains('is-active')).toBe(true);
      expect(wing.querySelector('.seam-wing-card[data-pane-id="%1"]').classList.contains('is-active')).toBe(false);

      card3After.click();
      expect(onSelect1).not.toHaveBeenCalled();
      expect(onSelect2).toHaveBeenCalledWith('%3');

      addAfter.click();
      expect(onAdd1).not.toHaveBeenCalled();
      expect(onAdd2).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  it('keeps deferred snapshots pending across interrupting animated stage switches and delays off-stage flushes', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: false, activePaneId: '%1' });
      const stageRect = { left: 8, top: 8, width: 700, height: 660 };
      const cardRect = { left: 730, top: 12, width: 220, height: 100 };
      f.win.HTMLElement.prototype.getBoundingClientRect = function mockRect() {
        if (this.classList?.contains('seam-wing-card')) return cardRect;
        return stageRect;
      };
      let currentBatch = [];
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        const handle = { onfinish: null, oncancel: null, cancel() {} };
        currentBatch.push(handle);
        return handle;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];

      const batch1 = [];
      currentBatch = batch1;
      session.selectPane('%2');
      expect(batch1.length).toBeGreaterThan(0);

      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 2, cols: 40, rows: 36, text: 'snap-p1-mid' }) });
      ws.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 2, cols: 40, rows: 36, text: 'snap-p2-mid' }) });
      expect(p1._flipDeferredSnapshot).toBeTruthy();
      expect(p2._flipDeferredSnapshot).toBeTruthy();

      const removeSpy = vi.spyOn(session.treeHost.classList, 'remove');
      const batch2 = [];
      currentBatch = batch2;
      session.selectPane('%1');
      expect(batch2.length).toBeGreaterThan(0);
      expect(removeSpy).not.toHaveBeenCalledWith('is-stage-transitioning');
      expect(p1._flipDeferredSnapshot).toBeTruthy();
      expect(p2._flipDeferredSnapshot).toBeTruthy();

      batch2.forEach((h) => h.onfinish?.());
      expect(p1._flipDeferredSnapshot).toBeNull();
      expect(new TextDecoder().decode(p1.term.writes.at(-1))).toContain('snap-p1-mid');
      expect(p2._flipDeferredSnapshot).toBeTruthy();

      vi.advanceTimersByTime(120);
      expect(p2._flipDeferredSnapshot).toBeNull();
      expect(new TextDecoder().decode(p2.term.writes.at(-1))).toContain('snap-p2-mid');
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('focuses the target terminal before starting playFlip animations on selectPane', async () => {
    vi.useFakeTimers();
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: false, activePaneId: '%1' });
      const stageRect = { left: 8, top: 8, width: 700, height: 660 };
      const cardRect = { left: 730, top: 12, width: 220, height: 100 };
      f.win.HTMLElement.prototype.getBoundingClientRect = function mockRect() {
        if (this.classList?.contains('seam-wing-card')) return cardRect;
        return stageRect;
      };
      f.win.HTMLElement.prototype.getAnimations = () => [];
      // Warm %2 once so its terminal exists, then switch back to %1.
      session.selectPane('%2');
      session.selectPane('%1');

      const events = [];
      const p2 = session.panes.get('%2');
      const origFocus = p2.term.focus.bind(p2.term);
      p2.term.focus = () => {
        events.push('focus');
        return origFocus();
      };
      f.win.HTMLElement.prototype.animate = function mockAnimate() {
        events.push('animate');
        return { onfinish: null, oncancel: null, cancel() {} };
      };

      session.selectPane('%2');
      const focusIdx = events.indexOf('focus');
      const animateIdx = events.indexOf('animate');
      expect(focusIdx).toBeGreaterThanOrEqual(0);
      expect(animateIdx).toBeGreaterThan(focusIdx);
      expect(f.win.document.activeElement).toBe(p2.term.textarea);
    } finally {
      session.dispose();
      f.close();
      vi.useRealTimers();
    }
  });

  it('normalizes and renders all 8 backend agent states including question/plan across cockpit, deck, edge, workplane, ribbon, and pane headers', async () => {
    expect(normalizeStageStatus('permission')).toBe('needs_you');
    expect(normalizeStageStatus('question')).toBe('needs_you');
    expect(normalizeStageStatus('plan')).toBe('needs_you');
    expect(normalizeStageStatus('waiting_attention')).toBe('needs_you');
    expect(normalizeStageStatus('monitoring')).toBe('monitoring');
    expect(normalizeStageStatus('unconfirmed')).toBe('unconfirmed');
    expect(normalizeStageStatus('interrupted')).toBe('interrupted');
    expect(normalizeStageStatus('cancelled')).toBe('interrupted');
    expect(normalizeStageStatus('failed')).toBe('failed');
    expect(normalizeStageStatus('working')).toBe('working');
    expect(normalizeStageStatus('done')).toBe('done');
    expect(normalizeStageStatus('idle')).toBe('idle');

    // resolvePaneStatus reads AgentStatus.getPane('permission') and falls back to AgentIcons.detectFromPane
    const mockGlobal = {
      AgentStatus: {
        getPane: (_srv, pid) => (pid === '%8' ? { status: 'permission', interactiveKind: 'question' } : null),
      },
      AgentIcons: {
        detectFromPane: (meta) => (meta?.title === '⏹ stopped' ? { status: 'interrupted' } : null),
      },
    };
    expect(resolvePaneStatus(mockGlobal, 'local', '%8')).toBe('needs_you');
    expect(resolvePaneStatus(mockGlobal, 'local', '%9', { title: '⏹ stopped' })).toBe('interrupted');

    // End-to-end SeamWindowSession in cockpit mode with live AgentStatus: permission(question), monitoring, unconfirmed, interrupted, failed
    const f = createSessionFixture();
    const now = Date.now() - 120_000;
    const statusMap = {
      '%1': {
        paneId: '%1', agentType: 'antigravity', appKind: 'antigravity', status: 'working',
        toolName: 'edit_file', lastMessage: 'Editing workbench.css', updatedAt: now,
      },
      '%2': {
        paneId: '%2', agentType: 'antigravity', appKind: 'antigravity', status: 'permission',
        toolName: 'ask_question', interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '目前是在哪个移动端环境测试的？' }] }),
        unread: true, updatedAt: now,
      },
      '%3': {
        paneId: '%3', agentType: 'claude', appKind: 'claude', status: 'monitoring',
        lastMessage: 'Watching deploy status', updatedAt: now,
      },
      '%4': {
        paneId: '%4', agentType: 'codex', appKind: 'codex', status: 'unconfirmed',
        reason: 'Waiting for output', updatedAt: now,
      },
      '%5': {
        paneId: '%5', agentType: 'antigravity', appKind: 'antigravity', status: 'interrupted',
        unread: true, reason: 'User pressed Esc', updatedAt: now,
      },
      '%6': {
        paneId: '%6', agentType: 'claude', appKind: 'claude', status: 'failed',
        reason: 'Error: build exited 1', updatedAt: now,
      },
    };
    const statusIconCalls = [];
    f.win.AgentStatus = { getPane: (_srv, pid) => statusMap[pid] || null };
    f.win.AgentIcons = {
      appIcon: () => '<svg class="mock-app"></svg>',
      resolveKind: () => 'antigravity',
      isAgentKind: () => true,
      labelOf: () => 'Antigravity',
      statusIcon: (st, unread, opts) => {
        statusIconCalls.push({ st, unread, interactiveKind: opts?.interactiveKind || '', surface: opts?.surface });
        return `<span class="agent-state-ico is-${opts?.interactiveKind === 'question' ? 'question' : st}"></span>`;
      },
    };

    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: false, activePaneId: '%1' });
      emitLayout(ws, { zoomed: false, activePaneId: '%1', paneCount: 6 });

      const cards = [...f.host.querySelectorAll('.seam-cockpit-wing .seam-wing-card')];
      // Urgent question (%2) and failed (%6) rank above working (%1) > monitoring (%3) > unconfirmed (%4) > unread interrupted (%5)
      expect(cards.map((c) => c.dataset.paneId)).toEqual(['%2', '%6', '%1', '%3', '%4', '%5']);

      const qCard = cards[0];
      expect(qCard.dataset.status).toBe('needs_you');
      expect(qCard.dataset.interactiveKind).toBe('question');
      expect(qCard.classList.contains('is-needs-you')).toBe(true);
      expect(qCard.classList.contains('is-question')).toBe(true);
      expect(qCard.querySelector('.seam-stage-dot.needs_you.is-question.has-glyph')?.title).toBe('等待回答');
      expect(qCard.querySelector('.seam-wing-verb')?.textContent).toBe('待回答');
      expect(qCard.querySelector('.seam-wing-summary')?.classList.contains('is-question')).toBe(true);
      expect(qCard.querySelector('.seam-wing-tail-text')?.textContent).toBe('目前是在哪个移动端环境测试的？');
      expect(qCard.querySelector('.seam-wing-time')).not.toBeNull();

      expect(cards[1].dataset.status).toBe('failed');
      expect(cards[1].querySelector('.seam-stage-dot.failed.has-glyph')?.title).toBe('异常失败');
      expect(cards[1].querySelector('.seam-wing-time')).not.toBeNull();

      expect(cards[2].dataset.status).toBe('working');
      expect(cards[2].querySelector('.seam-stage-dot.working.has-glyph .seam-stage-spinner')).not.toBeNull();

      expect(cards[3].dataset.status).toBe('monitoring');
      expect(cards[3].querySelector('.seam-stage-dot.monitoring.has-glyph')?.title).toBe('后台监控');
      expect(cards[3].querySelector('.seam-wing-time')).not.toBeNull();

      expect(cards[4].dataset.status).toBe('unconfirmed');
      expect(cards[4].querySelector('.seam-stage-dot.unconfirmed.has-glyph')?.title).toBe('待确认状态');
      expect(cards[4].querySelector('.seam-wing-time')).not.toBeNull();

      expect(cards[5].dataset.status).toBe('interrupted');
      expect(cards[5].classList.contains('is-unread')).toBe(true);
      expect(cards[5].querySelector('.seam-stage-dot.interrupted.is-unread.has-glyph')?.title).toBe('已中断');
      expect(cards[5].querySelector('.seam-wing-time')).not.toBeNull();

      // Pane header statusIcon received interactiveKind='question' for %2
      expect(statusIconCalls.some((c) => c.st === 'permission' && c.interactiveKind === 'question' && c.surface === 'pane-header')).toBe(true);

      // Keyed wing card cache invalidates when interactiveKind changes approval <-> question
      statusMap['%2'] = {
        ...statusMap['%2'],
        toolName: 'Bash',
        interactiveKind: 'approval',
        interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'npm test' } }),
      };
      f.win.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));
      const approvalCard = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      expect(approvalCard.classList.contains('is-needs-you')).toBe(true);
      expect(approvalCard.classList.contains('is-question')).toBe(false);
      expect(approvalCard.dataset.interactiveKind).toBe('approval');
      expect(approvalCard.querySelector('.seam-stage-dot.needs_you.has-glyph')?.title).toBe('等待确认');
      expect(approvalCard.querySelector('.seam-wing-verb')?.textContent).toBe('待确认');

      // Switch back to question and verify edge, deck, workplane, and ribbon parity
      statusMap['%2'] = {
        ...statusMap['%2'],
        toolName: 'ask_question',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '要继续部署吗？' }] }),
      };
      f.win.dispatchEvent(new f.win.CustomEvent('agent-status-changed'));

      session.setCockpitLayout('edge');
      const qEdgeSeg = f.host.querySelector('.seam-edge-seg[data-pane-id="%2"]');
      expect(qEdgeSeg?.classList.contains('needs_you')).toBe(true);
      expect(qEdgeSeg?.classList.contains('is-question')).toBe(true);
      expect(f.host.querySelector('.seam-edge-seg[data-pane-id="%3"]')?.classList.contains('monitoring')).toBe(true);
      expect(f.host.querySelector('.seam-edge-seg[data-pane-id="%4"]')?.classList.contains('unconfirmed')).toBe(true);
      expect(f.host.querySelector('.seam-edge-seg[data-pane-id="%5"]')?.classList.contains('interrupted')).toBe(true);

      session.setStageMode('deck');
      const qDeck = f.host.querySelector('.seam-deck-back[data-pane-id="%2"]');
      expect(qDeck?.classList.contains('is-question')).toBe(true);
      expect(qDeck?.querySelector('.seam-stage-dot.needs_you.is-question.has-glyph')).not.toBeNull();

      session.setStageMode('workplane');
      const qSheet = f.host.querySelector('.seam-wp-sheet[data-pane-id="%2"]');
      expect(qSheet?.classList.contains('is-question')).toBe(true);
      expect(qSheet?.querySelector('.seam-stage-dot.needs_you.is-question.has-glyph')).not.toBeNull();

      session.setStageMode('ribbon');
      const qMini = f.host.querySelector('.seam-ribbon-mini-item[data-pane-id="%2"] .seam-stage-dot.needs_you.is-question.has-glyph');
      expect(qMini).not.toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it.each([
    ['cockpit', '.seam-wing-card', 435, 'right', ['%1', '%2']],
    ['cockpit', '.seam-wing-card', 165, 'left', ['%2', '%1']],
    ['deck', '.seam-deck-back', 550, 'right', ['%1', '%2']],
  ])('keeps the %s drop preview out of layout and splits %s at x=%i', async (mode, selector, x, zone, order) => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: mode });
    try {
      const style = f.win.document.createElement('style');
      style.textContent = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
      f.win.document.head.append(style);
      await session.ready;
      hydrateThreePanes(f.sockets[0], { zoomed: true });
      const card = f.host.querySelector(selector + '[data-pane-id="%2"]');
      const pane = session.panes.get('%1').el;
      const stage = pane.parentElement;
      pane.getBoundingClientRect = stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
      const dataTransfer = { setData() {}, getData: () => '' };
      const drag = (el, type) => {
        const event = new f.win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 150 });
        Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
        el.dispatchEvent(event);
        return event;
      };
      drag(card, 'dragstart');
      expect(drag(pane, 'dragover').defaultPrevented).toBe(true);
      const preview = stage.querySelector('.seam-stage-drop-overlay');
      const css = f.win.getComputedStyle(preview);
      expect(css.position).toBe('absolute');
      expect(css.pointerEvents).toBe('none');
      expect(preview.dataset.zone).toBe(zone);
      stage.replaceChildren(pane);
      drag(pane, 'dragover');
      expect(stage.querySelector('.seam-stage-drop-overlay')).toBe(preview);
      expect(drag(pane, 'drop').defaultPrevented).toBe(true);
      expect(preview.isConnected).toBe(false);
      expect(session.getStageViewState().stageGroup).toEqual({
        type: 'split', dir: 'row', ratios: [0.5, 0.5],
        children: order.map((paneId) => ({ type: 'pane', paneId })),
      });
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('enables cross-window drag on active/background single cards, edge cards, deck cards, and multi-pane groups while excluding logical subagents and blocking self-drop', async () => {
    const f = createSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target, stageMode: 'cockpit' });
    const makeDataTransfer = () => {
      const store = new Map();
      return {
        effectAllowed: '',
        dropEffect: '',
        get types() { return [...store.keys()]; },
        setData(k, v) { store.set(k, String(v)); },
        getData(k) { return store.get(k) || ''; },
      };
    };
    const dispatchDrag = (el, type, dt, extra = {}) => {
      const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      for (const [k, v] of Object.entries(extra)) {
        Object.defineProperty(ev, k, { value: v });
      }
      el.dispatchEvent(ev);
      return ev;
    };

    try {
      await session.ready;
      const ws = f.sockets[0];
      hydrateThreePanes(ws, { zoomed: true, activePaneId: '%1' });

      // 1. Active single-pane card in cockpit wing is draggable and writes __anymuxPaneDrag + body.is-dragging-pane
      const activeCard1 = f.host.querySelector('.seam-wing-card[data-pane-id="%1"]');
      expect(activeCard1.draggable).toBe(true);
      const dt1 = makeDataTransfer();
      dispatchDrag(activeCard1, 'dragstart', dt1);
      expect(f.win.__anymuxPaneDrag).toEqual({
        kind: 'stage-pane',
        serverId: 'dev',
        sessionId: '$1',
        windowId: '@1',
        paneId: '%1',
        paneIds: ['%1'],
        groupId: null,
        stageGroup: null,
        sourcePaneCount: 3,
      });
      expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(true);
      expect(dt1.getData('text/plain')).toBe('stage-pane:%1');
      expect(JSON.parse(dt1.getData('application/x-anymux-stage-pane'))).toEqual(f.win.__anymuxPaneDrag);

      // Dragging active %1 over itself on the stage does NOT show drop overlay or self-split
      const stageEl = f.host.querySelector('.seam-cockpit-stage');
      stageEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
      const pane1El = session.panes.get('%1').el;
      pane1El.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
      const overSelf = dispatchDrag(pane1El, 'dragover', dt1, { clientX: 550, clientY: 200 });
      expect(overSelf.defaultPrevented).toBe(false);
      expect(stageEl.querySelector('.seam-stage-drop-overlay')).toBeNull();
      dispatchDrag(pane1El, 'drop', dt1, { clientX: 550, clientY: 200 });
      expect(session.getStageViewState().stageGroup).toEqual({ type: 'pane', paneId: '%1' });

      // dragend clears __anymuxPaneDrag and body class
      dispatchDrag(activeCard1, 'dragend', dt1);
      expect(f.win.__anymuxPaneDrag).toBeNull();
      expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(false);

      // 2. Cached single-pane wing card updates sourcePaneCount dynamically after layout changes
      const bgCard2 = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      emitLayout(ws, { paneCount: 4, activePaneId: '%1', zoomed: true });
      const bgCard2After = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
      expect(bgCard2After).toBe(bgCard2); // DOM node reused from cache
      const dtCached = makeDataTransfer();
      dispatchDrag(bgCard2After, 'dragstart', dtCached);
      expect(f.win.__anymuxPaneDrag.sourcePaneCount).toBe(4);
      dispatchDrag(bgCard2After, 'dragend', dtCached);

      // 3. Edge drawer active card is draggable too
      session.setCockpitLayout('edge');
      const edgeActiveCard = f.host.querySelector('.seam-edge-drawer .seam-wing-card[data-pane-id="%1"]');
      expect(edgeActiveCard?.draggable).toBe(true);
      session.setCockpitLayout('right');

      // 4. Multi-pane split group card (active & folded) is draggable and carries paneIds + groupId + stageGroup
      expect(session.splitPaneIntoStage('%2', 'right')).toBe(true);
      const gid = session.activeStageGroupId;
      const activeGroupCard = f.host.querySelector(`.seam-wing-card.is-pane-group.is-active[data-group-id="${gid}"]`);
      expect(activeGroupCard?.draggable).toBe(true);
      const dtGroup = makeDataTransfer();
      dispatchDrag(activeGroupCard, 'dragstart', dtGroup);
      expect(f.win.__anymuxPaneDrag).toMatchObject({
        kind: 'stage-pane',
        serverId: 'dev',
        sessionId: '$1',
        windowId: '@1',
        paneId: '%1',
        paneIds: ['%1', '%2'],
        groupId: gid,
        sourcePaneCount: 4,
      });
      expect(f.win.__anymuxPaneDrag.stageGroup).toEqual({
        type: 'split',
        dir: 'row',
        ratios: [0.5, 0.5],
        children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }],
      });
      // Multi-pane group drag over same-window stage does not trigger single-pane stage drop overlay
      const overStageGroup = dispatchDrag(stageEl, 'dragover', dtGroup, { clientX: 550, clientY: 200 });
      expect(overStageGroup.defaultPrevented).toBe(false);
      dispatchDrag(activeGroupCard, 'dragend', dtGroup);
      expect(f.win.__anymuxPaneDrag).toBeNull();

      // Switch to %3 so group (%1+%2) folds to background, and verify both cockpit wing & deck back group card drag
      session.selectPane('%3');
      const foldedGroupCard = f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${gid}"]`);
      expect(foldedGroupCard?.draggable).toBe(true);
      const dtFold = makeDataTransfer();
      dispatchDrag(foldedGroupCard, 'dragstart', dtFold);
      expect(f.win.__anymuxPaneDrag.paneIds).toEqual(['%1', '%2']);
      expect(f.win.__anymuxPaneDrag.groupId).toBe(gid);
      expect(f.win.__anymuxPaneDrag.stageGroup?.type).toBe('split');
      dispatchDrag(foldedGroupCard, 'dragend', dtFold);

      // Deck mode: folded group card & single-pane card are both draggable
      session.setStageMode('deck');
      const deckGroupCard = f.host.querySelector(`.seam-deck-back.is-pane-group[data-group-id="${gid}"]`);
      expect(deckGroupCard?.draggable).toBe(true);
      const dtDeckGroup = makeDataTransfer();
      dispatchDrag(deckGroupCard, 'dragstart', dtDeckGroup);
      expect(f.win.__anymuxPaneDrag.paneIds).toEqual(['%1', '%2']);
      expect(f.win.__anymuxPaneDrag.stageGroup?.type).toBe('split');
      dispatchDrag(deckGroupCard, 'dragend', dtDeckGroup);

      const deckSingleCard = f.host.querySelector('.seam-deck-back[data-pane-id="%4"]');
      expect(deckSingleCard?.draggable).toBe(true);
      const dtDeckSingle = makeDataTransfer();
      dispatchDrag(deckSingleCard, 'dragstart', dtDeckSingle);
      expect(f.win.__anymuxPaneDrag.paneIds).toEqual(['%4']);
      expect(f.win.__anymuxPaneDrag.stageGroup).toBeNull();
      dispatchDrag(deckSingleCard, 'dragend', dtDeckSingle);

      // 5. Implicit group with pure logical subagent excludes subagent from paneIds
      f.win.AnymuxTeamDock = {
        getSnapshot: () => ({
          workers: [{ id: 'w-logical', name: 'helper', parent_pane_id: '%4', pane_id: '', state: 'working' }],
          gates: [],
        }),
        getSnapshotForPane: () => ({ workers: [], gates: [] }),
      };
      session.setStageMode('cockpit');
      const implicitCard = f.host.querySelector('.seam-wing-card.is-pane-group.is-implicit-group[data-pane-id="%4"]');
      expect(implicitCard?.draggable).toBe(true);
      const dtImplicit = makeDataTransfer();
      dispatchDrag(implicitCard, 'dragstart', dtImplicit);
      expect(f.win.__anymuxPaneDrag.paneId).toBe('%4');
      expect(f.win.__anymuxPaneDrag.paneIds).toEqual(['%4']);
      expect(f.win.__anymuxPaneDrag.groupId).toBeNull();
      expect(f.win.__anymuxPaneDrag.stageGroup).toBeNull();
      dispatchDrag(implicitCard, 'dragend', dtImplicit);

      // 6. Foreign window or foreign server stage-pane drag (e.g. from sidebar pane row / Live Strip) must NOT highlight or drop onto current stage
      const foreignCases = [
        { kind: 'stage-pane', serverId: 'dev', sessionId: '$1', windowId: '@9', paneId: '%99', paneIds: ['%99'], groupId: null, stageGroup: null, sourcePaneCount: 2 },
        { kind: 'stage-pane', serverId: 'other-host', sessionId: '$1', windowId: '@1', paneId: '%2', paneIds: ['%2'], groupId: null, stageGroup: null, sourcePaneCount: 2 },
      ];
      const handleDropSpy = vi.spyOn(session, 'handleStageDrop');
      for (const foreignDrag of foreignCases) {
        const dtForeign = makeDataTransfer();
        dtForeign.setData('text/plain', 'stage-pane:' + foreignDrag.paneId);
        dtForeign.setData('application/x-anymux-stage-pane', JSON.stringify(foreignDrag));
        f.win.__anymuxPaneDrag = foreignDrag;
        const stageNow = f.host.querySelector('.seam-cockpit-stage');
        stageNow.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
        const overEv = dispatchDrag(stageNow, 'dragover', dtForeign, { clientX: 550, clientY: 200 });
        expect(overEv.defaultPrevented).toBe(false);
        expect(stageNow.querySelector('.seam-stage-drop-overlay')).toBeNull();
        const dropEv = dispatchDrag(stageNow, 'drop', dtForeign, { clientX: 550, clientY: 200 });
        expect(dropEv.defaultPrevented).toBe(false);
        f.win.__anymuxPaneDrag = null;
      }
      expect(handleDropSpy).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      f.close();
    }
  });
});

describe('Stage cards full parity (team wing, group dedup & children, compact, hover detail card, cache sig, deck & workplane)', () => {
  it('upgrades team wing cards with agent icon, decoded interactive prompt verb/summary, child strip, and full meta row', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    win.AgentIcons = {
      appIcon: (kind, id) => `<svg class="mock-agent-ico" data-kind="${kind}" data-id="${id}"></svg>`,
      formatShortModel: (m) => (m === 'claude-opus-4-6' ? 'opus-4.6' : m),
    };
    const now = Date.now();
    const active = makeMockEntry(doc, '%1', 0, 'Main');
    const questionWorker = {
      id: 'tw-q',
      name: 'db-migrator',
      parent_pane_id: '%1',
      pane_id: '%21',
      server_id: 'srv-prod',
      worktree_path: '/repo/.wt/db',
      state: 'running',
      unread_attention: 1,
      checkpoint_text: '{"raw":"should-not-leak"}',
      agentStatus: {
        appKind: 'claude',
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({
          questions: [{ question: '要自动回滚失败迁移吗？', options: [{ label: '自动回滚', recommended: true }, { label: '保留现场' }] }],
        }),
        model: 'claude-opus-4-6',
        contextPct: 88,
        updatedAt: now - 120_000,
        subagents: [{ id: 'sub-1', name: 'sql-lint', status: 'working', prompt: '校验 DDL' }],
        backgroundCommands: [{ label: '5m timer', durationMs: 300_000, startedAt: now - 60_000 }],
      },
    };
    const workingWorker = {
      id: 'tw-w',
      name: 'css-polisher',
      parent_pane_id: '%1',
      pane_id: '%22',
      server_id: 'srv-prod',
      worktree_path: '/repo/.wt/css',
      state: 'running',
      agentStatus: {
        agentType: 'codex',
        status: 'working',
        toolName: 'edit_file',
        shortModel: 'gpt-5',
        lastMessage: '完善玻璃主题变量',
        updatedAt: now - 30_000,
      },
    };

    renderCockpitView({
      doc,
      host,
      activeEntry: active,
      bgEntries: [],
      cockpitLayout: 'right',
      getStatus: () => 'idle',
      teamWorkers: [questionWorker, workingWorker],
      pendingGates: [],
      onTeamAction: vi.fn(),
    });

    const qCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="tw-q"]');
    expect(qCard).not.toBeNull();
    expect(qCard.dataset.serverId).toBe('srv-prod');
    expect(qCard.dataset.interactiveKind).toBe('question');
    expect(qCard.classList.contains('is-question')).toBe(true);
    expect(qCard.querySelector('.seam-wing-ico svg.mock-agent-ico')?.dataset.kind).toBe('claude');
    expect(qCard.querySelector('.seam-wing-summary .seam-wing-verb')?.textContent).toBe('待回答');
    expect(qCard.querySelector('.seam-wing-summary .seam-wing-tail-text')?.textContent).toBe('要自动回滚失败迁移吗？');
    expect(qCard.textContent).not.toContain('should-not-leak');
    expect(qCard.querySelector('.seam-wing-meta:not(.is-perf-only) .seam-wing-meta-left')?.textContent).toBe('opus-4.6');
    expect(qCard.querySelector('.seam-ctx-chip.is-danger')?.textContent).toBe('88%');
    expect(qCard.querySelector('.seam-wing-time')).not.toBeNull();
    expect(qCard.querySelector('.seam-perf-chip[data-perf-pane="%21"]')).not.toBeNull();
    expect(qCard.querySelectorAll('.seam-wing-children .seam-wing-child')).toHaveLength(2);
    expect(qCard.querySelector('.seam-wing-opt.is-recommended')?.textContent).toContain('自动回滚');

    const wCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="tw-w"]');
    expect(wCard.querySelector('.seam-wing-ico svg.mock-agent-ico')?.dataset.kind).toBe('codex');
    expect(wCard.querySelector('.seam-wing-summary .seam-wing-verb')?.textContent).toBe('编辑');
    expect(wCard.querySelector('.seam-wing-summary .seam-wing-tail-text')?.textContent).toBe('完善玻璃主题变量');
    expect(wCard.querySelector('.seam-wing-meta-left')?.textContent).toBe('gpt-5');

    dom.window.close();
  });

  it('eliminates duplicate approve buttons in group wing cards, shows owner badge, keeps secondary worker inline button, and renders member child strips', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const win = dom.window;
    const doc = win.document;
    const onTeamAction = vi.fn();
    const onSelect = vi.fn();
    const now = Date.now();

    const w1 = {
      id: 'w1',
      name: 'primary-worker',
      parent_pane_id: '%1',
      pane_id: '%11',
      server_id: 'dev',
      state: 'running',
      unread_attention: 1,
      agentStatus: {
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'approval',
        interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm build' } }),
        subagents: [{ id: 's1', name: 'bundle-check', status: 'working' }],
        updatedAt: now,
      },
    };
    const w2 = {
      id: 'w2',
      name: 'secondary-worker',
      parent_pane_id: '%1',
      pane_id: '',
      server_id: 'dev',
      state: 'running',
      unread_attention: 1,
      checkpoint_text: 'Waiting approve',
    };
    const w3Question = {
      id: 'w3',
      name: 'secondary-question-worker',
      parent_pane_id: '%1',
      pane_id: '%12',
      server_id: 'dev',
      state: 'running',
      unread_attention: 1,
      agentStatus: {
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '选哪种缓存策略？', options: [{ label: 'LRU' }, { label: 'LFU' }] }] }),
        updatedAt: now,
      },
    };

    const groupModel = buildPaneGroupCardModel({
      groupId: 'grp-dedup',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
      cardModelsByPaneId: new Map([
        ['%1', {
          index: 0, title: 'Lead', status: 'working', serverId: 'dev', spineSnippet: 'Orchestrating',
          subagents: [{ id: 'p-sub1', name: 'test-runner', status: 'working', prompt: 'vitest' }],
          backgroundCommands: [{ label: '15m timer', durationMs: 900_000, startedAt: now }],
        }],
        ['%2', { index: 1, title: 'Logs', status: 'idle', serverId: 'dev', spineSnippet: '' }],
      ]),
      workersByParent: new Map([['%1', [w1, w2, w3Question]]]),
    });

    const wrap = createGroupWingCard(doc, groupModel, { onTeamAction, onSelect });
    doc.getElementById('host').append(wrap);

    // Primary waiting worker w1 has NO duplicate inline button in its member row; bottom block owns it with owner label
    expect(wrap.querySelector('.seam-group-member-row[data-worker-id="w1"] .am-btn')).toBeNull();
    expect(wrap.querySelector('.seam-wing-attn-owner')?.textContent).toBe('primary-worker');
    expect(wrap.querySelectorAll('.seam-wing-actions button[data-decision]')).toHaveLength(2);

    // Secondary approval worker w2 keeps compact inline primary approve button
    const w2InlineBtn = wrap.querySelector('.seam-group-member-row[data-worker-id="w2"] .am-btn.is-primary');
    expect(w2InlineBtn?.textContent).toBe('允许');
    w2InlineBtn.click();
    expect(onTeamAction).toHaveBeenCalledWith('approve', { worker: w2, allow: true });

    // Secondary non-gate question worker w3 must NOT render an inline "允许" button
    expect(wrap.querySelector('.seam-group-member-row[data-worker-id="w3"] .am-btn')).toBeNull();

    // Member child strips render directly inside .seam-group-members for both active pane %1 and active worker w1
    const memberChildren = [...wrap.querySelectorAll('.seam-group-members .seam-wing-children.is-group-member-children')];
    expect(memberChildren).toHaveLength(2);
    expect(memberChildren[0].textContent).toContain('test-runner');
    expect(memberChildren[0].textContent).toContain('15m timer');
    expect(memberChildren[1].classList.contains('is-subagent-children')).toBe(true);
    expect(memberChildren[1].textContent).toContain('bundle-check');

    // Ordinary pane needs_you without interactivePrompt also gets bottom actions + owner badge
    const paneOnlyGroup = buildPaneGroupCardModel({
      groupId: 'grp-pane-only',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%5' }, { type: 'pane', paneId: '%6' }] },
      cardModelsByPaneId: new Map([
        ['%5', { index: 0, title: 'Shell', status: 'idle', serverId: 'dev', spineSnippet: '' }],
        ['%6', { index: 1, title: 'Claude', status: 'needs_you', serverId: 'dev', spineSnippet: 'Run bash?' }],
      ]),
    });
    const paneWrap = createGroupWingCard(doc, paneOnlyGroup, { onSelect });
    expect(paneWrap.querySelector('.seam-wing-attn-owner')?.textContent).toBe('#2 Claude');
    expect(paneWrap.querySelector('.seam-wing-actions button[data-decision="allow"]')).not.toBeNull();
    expect(paneWrap.querySelector('.seam-wing-actions button[data-decision="deny"]')).not.toBeNull();

    dom.window.close();
  });

  it('renders child strip on compact cards, opens shared hover detail card on +N / custom / child +N with fallback, and invalidates wing cache on child/timestamp updates', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    const onSelect = vi.fn();

    // 1. Compact card still renders child strip when status is active
    const compactCard = createWingCard(doc, makeMockEntry(doc, '%8', 0, 'Worker'), {
      status: 'working',
      cardModel: {
        paneId: '%8', index: 0, title: 'Worker', status: 'working', compact: true, serverId: 'srv-1',
        subagents: [
          { id: 's1', name: 'a', status: 'working' },
          { id: 's2', name: 'b', status: 'working' },
          { id: 's3', name: 'c', status: 'working' },
        ],
        backgroundCommands: [],
        metaItems: [],
      },
      onSelect,
    });
    host.append(compactCard);
    expect(compactCard.classList.contains('is-compact')).toBe(true);
    expect(compactCard.dataset.serverId).toBe('srv-1');
    expect(compactCard.querySelectorAll('.seam-wing-children .seam-wing-child')).toHaveLength(2);

    const showHover = vi.fn(() => true);
    win.AppShell = { showAgentHoverCard: showHover };

    // Clicking child strip +1 invokes showAgentHoverCard without selecting pane
    const childMore = compactCard.querySelector('button.seam-wing-child-more');
    expect(childMore?.textContent).toBe('+1');
    childMore.click();
    expect(showHover).toHaveBeenCalledWith(compactCard, { serverId: 'srv-1', paneId: '%8' });
    expect(onSelect).not.toHaveBeenCalled();

    // 2. Question card (>3 options): +N and 自定义 both open showAgentHoverCard, and fall back to onSelect when unavailable/false
    showHover.mockClear();
    const q5Card = createWingCard(doc, makeMockEntry(doc, '%9', 1, 'Ask5'), {
      status: 'needs_you',
      cardModel: {
        paneId: '%9', index: 1, title: 'Ask5', status: 'needs_you', compact: false, serverId: 'srv-1',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({
          questions: [{
            question: '选择目标环境',
            options: [{ label: 'Dev' }, { label: 'Staging' }, { label: 'Prod' }, { label: 'Canary' }, { label: 'Local' }],
          }],
        }),
        metaItems: [],
      },
      onSelect,
    });
    host.append(q5Card);
    const optMore = q5Card.querySelector('.seam-wing-opt-more');
    const optCustom = q5Card.querySelector('.seam-wing-opt-custom');
    expect(optMore?.textContent).toBe('+2');
    expect(optCustom?.textContent).toBe('自定义');
    optMore.click();
    expect(showHover).toHaveBeenLastCalledWith(q5Card, { serverId: 'srv-1', paneId: '%9' });
    optCustom.click();
    expect(showHover).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();

    // Returning false falls back to onSelect
    showHover.mockReturnValue(false);
    optMore.click();
    expect(onSelect).toHaveBeenCalledWith('%9');
    onSelect.mockClear();
    delete win.AppShell;
    optCustom.click();
    expect(onSelect).toHaveBeenCalledWith('%9');

    // Question with <=3 options still provides compact 自定义 button
    const q2Card = createWingCard(doc, makeMockEntry(doc, '%10', 2, 'Ask2'), {
      status: 'needs_you',
      cardModel: {
        paneId: '%10', index: 2, title: 'Ask2', status: 'needs_you', compact: false, serverId: 'srv-1',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '继续？', options: [{ label: '是' }, { label: '否' }] }] }),
        metaItems: [],
      },
      onSelect,
    });
    expect(q2Card.querySelector('.seam-wing-opt-more')).toBeNull();
    expect(q2Card.querySelector('.seam-wing-opt-custom')?.textContent).toBe('自定义');

    // 3. Wing card cache invalidates on subagent lastMessage, bg durationMs, and needs_you timestamps
    const active = makeMockEntry(doc, '%1', 0, 'Main');
    const bg = makeMockEntry(doc, '%2', 1, 'Agent');
    let bgModel = {
      paneId: '%2', index: 1, title: 'Agent', status: 'needs_you', compact: false, serverId: 'srv-1',
      interactiveKind: 'approval',
      interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm test' } }),
      subagents: [{ id: 's1', name: 'sub', status: 'working', lastMessage: 'step 1' }],
      backgroundCommands: [{ id: 'b1', label: 'timer', durationMs: 60_000 }],
      updatedAt: 1000,
      stateStartedAt: 900,
      metaItems: [],
    };
    renderCockpitView({
      doc, host, activeEntry: active, bgEntries: [bg], cockpitLayout: 'right',
      getStatus: () => bgModel.status,
      getCardModel: () => bgModel,
      onSelect,
    });
    const cardInitial = host.querySelector('.seam-wing-card[data-pane-id="%2"]');

    // Updating subagents[0].lastMessage invalidates cache
    bgModel = { ...bgModel, subagents: [{ id: 's1', name: 'sub', status: 'working', lastMessage: 'step 2' }] };
    refreshWingContainer(host, { bgEntries: [bg] });
    const cardAfterSubMsg = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(cardAfterSubMsg).not.toBe(cardInitial);

    // Updating backgroundCommands[0].durationMs invalidates cache
    bgModel = { ...bgModel, backgroundCommands: [{ id: 'b1', label: 'timer', durationMs: 120_000 }] };
    refreshWingContainer(host, { bgEntries: [bg] });
    const cardAfterBgDur = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(cardAfterBgDur).not.toBe(cardAfterSubMsg);

    // Updating needs_you updatedAt/stateStartedAt invalidates cache
    bgModel = { ...bgModel, updatedAt: 2000, stateStartedAt: 1800 };
    refreshWingContainer(host, { bgEntries: [bg] });
    const cardAfterTs = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(cardAfterTs).not.toBe(cardAfterBgDur);

    dom.window.close();
  });

  it('brings Deck back cards and Workplane sheets to full parity with child strips, interactive actions, group pane actions, and CSS rules', async () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const win = dom.window;
    const doc = win.document;
    const host = doc.getElementById('host');
    win.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, success: true }),
    }));
    const onSelect = vi.fn();
    const onTeamAction = vi.fn();
    const now = Date.now();

    const active = makeMockEntry(doc, '%1', 0, 'Main');
    const bgAsk = makeMockEntry(doc, '%2', 1, 'Claude');
    const bgGroupPane1 = makeMockEntry(doc, '%3', 2, 'Api');
    const bgGroupPane2 = makeMockEntry(doc, '%4', 3, 'Web');

    const askModel = {
      paneId: '%2', index: 1, title: 'Claude', status: 'needs_you', compact: false, serverId: 'srv-1',
      interactiveKind: 'question',
      actionVerb: '待回答',
      primaryText: '发布前跑 e2e 吗？',
      interactivePrompt: JSON.stringify({
        questions: [{ question: '发布前跑 e2e 吗？', options: [{ label: '跑全量', recommended: true }, { label: '跳过' }] }],
      }),
      subagents: [{ id: 's1', name: 'e2e-check', status: 'working' }],
      backgroundCommands: [],
      metaItems: ['opus'],
      updatedAt: now,
      stateStartedAt: now - 1000,
      spineSnippet: '发布前跑 e2e 吗？',
    };

    const paneGroupModel = buildPaneGroupCardModel({
      groupId: 'grp-deck-pane',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%3' }, { type: 'pane', paneId: '%4' }] },
      cardModelsByPaneId: new Map([
        ['%3', { index: 2, title: 'Api', status: 'working', serverId: 'srv-1', spineSnippet: 'Running' }],
        ['%4', {
          index: 3, title: 'Web', status: 'needs_you', serverId: 'srv-1',
          interactiveKind: 'approval',
          interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'npm run deploy' } }),
          spineSnippet: 'Bash: npm run deploy',
        }],
      ]),
    });

    const deckWorker = {
      id: 'dw-1',
      name: 'deck-worker',
      parent_pane_id: '%1',
      pane_id: '%31',
      server_id: 'srv-1',
      worktree_path: '/repo/.wt/dw',
      state: 'running',
      unread_attention: 1,
      agentStatus: {
        agentType: 'codex',
        status: 'permission',
        interactiveKind: 'trust',
        interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } }),
        subagents: [{ id: 'ws1', name: 'trust-sub', status: 'working' }],
        updatedAt: now,
      },
    };

    // 1. Deck view parity
    renderDeckView({
      doc,
      host,
      activeEntry: active,
      bgEntries: [bgAsk, bgGroupPane1, bgGroupPane2],
      wingItems: [
        { kind: 'pane', orderKey: 'pane:%2', minIndex: 1, entry: bgAsk },
        { kind: 'group', orderKey: paneGroupModel.orderKey, minIndex: paneGroupModel.minIndex, groupModel: paneGroupModel },
      ],
      teamWorkers: [deckWorker],
      pendingGates: [],
      viewportWidth: 1000,
      getStatus: (e) => (e.paneId === '%2' ? 'needs_you' : 'idle'),
      getCardModel: (e) => (e.paneId === '%2' ? askModel : null),
      onSelect,
      onTeamAction,
    });

    const deckPane = host.querySelector('.seam-deck-back[data-pane-id="%2"]');
    expect(deckPane.dataset.serverId).toBe('srv-1');
    expect(deckPane.querySelector('.seam-deck-body .seam-wing-children .seam-wing-child-name')?.textContent).toBe('e2e-check');
    const deckOpt = deckPane.querySelector('.seam-deck-body .seam-wing-opt[data-opt-index="0"]');
    expect(deckOpt).not.toBeNull();
    deckOpt.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(win.fetch).toHaveBeenCalledWith(
      '/api/agent-events/interactive-reply',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"paneId":"%2"') }),
    );
    expect(onSelect).not.toHaveBeenCalled();

    // Deck worker back card shows decoded trust verb/summary, child strip, and trust choices
    const deckWorkerCard = host.querySelector('.seam-deck-back[data-worker-id="dw-1"]');
    expect(deckWorkerCard.querySelector('.seam-deck-body .seam-wing-verb')?.textContent).toBe('信任目录');
    expect(deckWorkerCard.querySelector('.seam-deck-body .seam-wing-children .seam-wing-child-name')?.textContent).toBe('trust-sub');
    expect(deckWorkerCard.querySelector('.seam-deck-body .seam-wing-actions button[data-choice-send]')).not.toBeNull();

    // Deck group back card supports ordinary pane waiting member with owner badge + actions
    const deckGroupCard = host.querySelector('.seam-deck-back.is-pane-group[data-group-id="grp-deck-pane"]');
    expect(deckGroupCard.querySelector('.seam-deck-body .seam-wing-attn-owner')?.textContent).toBe('#4 Web');
    expect(deckGroupCard.querySelector('.seam-deck-body .seam-wing-actions button[data-decision="allow"]')).not.toBeNull();

    // 2. Workplane view parity (ordinary pane sheet + team worker sheet)
    win.fetch.mockClear();
    const onZoomPane = vi.fn();
    renderWorkplaneView({
      doc,
      host,
      entries: [active, bgAsk],
      activePaneId: '%1',
      workplaneState: { panX: 0, panY: 0, zoom: 1, positions: new Map() },
      getStatus: (e) => (e.paneId === '%2' ? 'needs_you' : 'idle'),
      getCardModel: (e) => (e.paneId === '%2' ? askModel : null),
      onZoomPane,
      onZoomChange: vi.fn(),
      onReset: vi.fn(),
      teamWorkers: [deckWorker, {
        id: 'dw-approve',
        name: 'approve-worker',
        parent_pane_id: '%1',
        pane_id: '',
        worktree_path: '/repo/.wt/ap',
        state: 'running',
        unread_attention: 1,
        checkpoint_text: '允许执行 lint？',
      }],
      pendingGates: [],
      onTeamAction,
    });

    const wpPane = host.querySelector('.seam-wp-sheet[data-pane-id="%2"]');
    expect(wpPane.dataset.serverId).toBe('srv-1');
    expect(wpPane.querySelector('.seam-wp-tail .seam-wing-children .seam-wing-child-name')?.textContent).toBe('e2e-check');
    const wpOpt = wpPane.querySelector('.seam-wp-tail .seam-wing-opt[data-opt-index="0"]');
    expect(wpOpt).not.toBeNull();
    wpOpt.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(win.fetch).toHaveBeenCalledWith(
      '/api/agent-events/interactive-reply',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"paneId":"%2"') }),
    );
    expect(onZoomPane).not.toHaveBeenCalled();

    const wpTrustWorker = host.querySelector('.seam-wp-sheet.is-team-worker[data-worker-id="dw-1"]');
    expect(wpTrustWorker.querySelector('.seam-wp-tail .seam-wing-verb')?.textContent).toBe('信任目录');
    expect(wpTrustWorker.querySelector('.seam-wp-tail .seam-wing-tail-text')?.textContent).toBe('是否信任当前目录中的文件？');
    expect(wpTrustWorker.querySelector('.seam-wp-tail .seam-wing-children .seam-wing-child-name')?.textContent).toBe('trust-sub');
    expect(wpTrustWorker.querySelector('.seam-wp-tail .seam-wing-actions button[data-choice-send]')).not.toBeNull();

    const wpApproveWorker = host.querySelector('.seam-wp-sheet.is-team-worker[data-worker-id="dw-approve"]');
    const wpApproveBtns = [...wpApproveWorker.querySelectorAll('.seam-wp-tail .seam-wing-actions .am-btn')];
    expect(wpApproveBtns.map((b) => b.textContent)).toEqual(['允许', '拒绝']);
    wpApproveBtns[1].click();
    expect(onTeamAction).toHaveBeenCalledWith('approve', { worker: expect.objectContaining({ id: 'dw-approve' }), allow: false });

    // 3. CSS contracts for compact spacing, line-clamp, light/glass button hover specificity, deck expansion & workplane scroll
    const css = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
    expect(css).toContain('.seam-wing-card.is-compact:has(.seam-wing-actions, .seam-wing-children) { gap: 5px; }');
    expect(css).toContain('max-height: 2.9em;');
    // Compact +N / 自定义 button rule must have higher specificity and follow base .am-btn so its dimensions/color take effect
    const baseBtnIdx = css.indexOf(':where(.seam-wing-actions, .seam-group-member-row) .am-btn {');
    const optMoreIdx = css.indexOf('.seam-wing-actions .seam-wing-opt-more,');
    expect(baseBtnIdx).toBeGreaterThan(-1);
    expect(optMoreIdx).toBeGreaterThan(baseBtnIdx);
    // Light & glass themes preserve primary/deny hover contrast and exclude .is-primary/.is-deny from generic hover overrides
    expect(css).toContain('html[data-color-scheme="light"] .seam-wing-children');
    expect(css).not.toMatch(/html\[data-color-scheme="light"\]\s+\.seam-wing-opt\s*\{/);
    expect(css).toContain('html[data-color-scheme="light"] .seam-wing-opt.is-recommended');
    expect(css).toContain('html[data-color-scheme="light"] .seam-wing-actions .am-btn:not(.is-primary):not(.is-deny):hover:not(:disabled)');
    expect(css).toMatch(/html\[data-color-scheme="light"\]\s+\.seam-wing-actions\s+\.am-btn\.is-primary:hover:not\(:disabled\)\s*\{[^}]*--ui-on-accent/);
    expect(css).toMatch(/html\[data-color-scheme="light"\]\s+\.seam-wing-actions\s+\.am-btn\.is-deny:hover:not\(:disabled\)\s*\{[^}]*--agent-failed/);
    expect(css).toContain('html[data-backdrop-active] .seam-wing-children');
    expect(css).toContain('html[data-backdrop-active] .seam-wing-actions .am-btn');
    expect(css).toContain('html[data-backdrop-active] .seam-wing-opt.is-recommended');
    expect(css).toContain('html[data-backdrop-active] .seam-wing-actions .am-btn:not(.is-primary):not(.is-deny):hover:not(:disabled)');
    expect(css).toMatch(/html\[data-backdrop-active\]\s+\.seam-wing-actions\s+\.am-btn\.is-primary:hover:not\(:disabled\)\s*\{[^}]*--ui-on-accent/);
    expect(css).toMatch(/html\[data-backdrop-active\]\s+\.seam-wing-actions\s+\.am-btn\.is-deny:hover:not\(:disabled\)\s*\{[^}]*--agent-failed/);
    expect(css).toContain('html[data-backdrop-active][data-color-scheme="light"] .seam-wing-actions .am-btn:not(.is-primary):not(.is-deny):hover:not(:disabled)');
    expect(css).toMatch(/html\[data-backdrop-active\]\[data-color-scheme="light"\]\s+\.seam-wing-actions\s+\.am-btn\.is-primary:hover:not\(:disabled\)\s*\{[^}]*--ui-on-accent/);
    expect(css).toMatch(/html\[data-backdrop-active\]\[data-color-scheme="light"\]\s+\.seam-wing-actions\s+\.am-btn\.is-deny:hover:not\(:disabled\)\s*\{[^}]*--agent-failed/);
    expect(css).toContain('.seam-deck-back:has(.seam-wing-actions, .seam-wing-children):hover');
    expect(css).toContain('max-height: min(300px, 58vh);');
    expect(css).toMatch(/\.seam-deck-body\s*\{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.seam-wp-tail\s*\{[^}]*overflow-y:\s*auto/);

    dom.window.close();
  });

  it('aligns stage child-row fallback without AgentIcons (hiding opaque IDs, stripping Swarm Worker, preferring toolDetail/task, numbering unnamed) and invalidates wing cache on subagent metadata updates', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
    const doc = dom.window.document;
    const host = doc.getElementById('host');
    const onSelect = vi.fn();

    // 1. Single UUID-only subagent + run_command -> never exposes dfec22e6, falls back to 子代理 · 执行
    const uuidCard = createWingCard(doc, makeMockEntry(doc, '%11', 0, 'Agy'), {
      status: 'working',
      cardModel: {
        paneId: '%11', index: 0, title: 'Agy', status: 'working', agentType: 'antigravity', serverId: 'local',
        subagents: [
          { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', agentType: 'antigravity', status: 'working', toolName: 'run_command' },
        ],
        backgroundCommands: [],
        metaItems: [],
      },
      onSelect,
    });
    expect(uuidCard.querySelector('.seam-wing-child-name')?.textContent).toBe('子代理');
    expect(uuidCard.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 执行');
    expect(uuidCard.textContent).not.toContain('dfec22e6');

    // 2. Named + toolDetail and Swarm Worker role + task
    const namedCard = createWingCard(doc, makeMockEntry(doc, '%12', 1, 'Agy'), {
      status: 'working',
      cardModel: {
        paneId: '%12', index: 1, title: 'Agy', status: 'working', agentType: 'antigravity', serverId: 'local',
        subagents: [
          { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', status: 'working', toolName: 'edit_file', toolDetail: '编辑 workbench.css' },
          { id: 'aa11bb22-1866-44d6-b39e-a76cc8ec5297', role: 'Swarm Worker (ui-verifier)', status: 'working', task: 'Verify UI fixes', toolName: 'run_command' },
        ],
        backgroundCommands: [],
        metaItems: [],
      },
      onSelect,
    });
    const namedRows = [...namedCard.querySelectorAll('.seam-wing-children .seam-wing-child')];
    expect(namedRows).toHaveLength(2);
    expect(namedRows[0].querySelector('.seam-wing-child-name')?.textContent).toBe('layout-fixer');
    expect(namedRows[0].querySelector('.seam-wing-child-detail')?.textContent).toBe('· 编辑 workbench.css');
    expect(namedRows[1].querySelector('.seam-wing-child-name')?.textContent).toBe('ui-verifier');
    expect(namedRows[1].querySelector('.seam-wing-child-detail')?.textContent).toBe('· Verify UI fixes');

    // 2b. Legitimate English hex-letter words, numbers, and prefixed names are preserved (not mistaken for opaque IDs)
    const nonOpaqueCard = createWingCard(doc, makeMockEntry(doc, '%14', 3, 'Agy'), {
      status: 'working',
      cardModel: {
        paneId: '%14', index: 3, title: 'Agy', status: 'working', agentType: 'antigravity', serverId: 'local',
        subagents: [
          { id: 's1', name: 'facade', status: 'working', task: 'decade' },
          { id: 's2', name: 'worker-facade', status: 'working', task: '123456' },
        ],
        backgroundCommands: [],
        metaItems: [],
      },
      onSelect,
    });
    const nonOpaqueRows = [...nonOpaqueCard.querySelectorAll('.seam-wing-children .seam-wing-child')];
    expect(nonOpaqueRows.map((r) => [
      r.querySelector('.seam-wing-child-name')?.textContent,
      r.querySelector('.seam-wing-child-detail')?.textContent,
    ])).toEqual([
      ['facade', '· decade'],
      ['worker-facade', '· 123456'],
    ]);

    // 3. Multiple unnamed subagents -> 子代理 1 / 子代理 2 (no hex IDs)
    const unnamedMultiCard = createWingCard(doc, makeMockEntry(doc, '%13', 2, 'Agy'), {
      status: 'working',
      cardModel: {
        paneId: '%13', index: 2, title: 'Agy', status: 'working', agentType: 'antigravity', serverId: 'local',
        subagents: [
          { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', status: 'working', toolName: 'view_file' },
          { id: 'sub-1700000000000-2', status: 'working', toolName: 'replace_file_content' },
        ],
        backgroundCommands: [],
        metaItems: [],
      },
      onSelect,
    });
    const multiRows = [...unnamedMultiCard.querySelectorAll('.seam-wing-children .seam-wing-child')];
    expect(multiRows.map((r) => [
      r.querySelector('.seam-wing-child-name')?.textContent,
      r.querySelector('.seam-wing-child-detail')?.textContent,
    ])).toEqual([
      ['子代理 1', '· 读取'],
      ['子代理 2', '· 编辑'],
    ]);
    expect(unnamedMultiCard.textContent).not.toMatch(/dfec22e6|sub-1700000000000/);

    // 4. buildWingCardSignature invalidates cockpit cache on subagent name / role / toolDetail / task updates
    const active = makeMockEntry(doc, '%1', 0, 'Main');
    const bg = makeMockEntry(doc, '%2', 1, 'Agent');
    let bgModel = {
      paneId: '%2', index: 1, title: 'Agent', status: 'working', compact: false, serverId: 'local', agentType: 'antigravity',
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', status: 'working', toolName: 'view_file', toolDetail: '读取 foo.js' }],
      backgroundCommands: [],
      metaItems: [],
    };
    renderCockpitView({
      doc, host, activeEntry: active, bgEntries: [bg], cockpitLayout: 'right',
      getStatus: () => bgModel.status,
      getCardModel: () => bgModel,
      onSelect,
    });
    const card0 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card0.querySelector('.seam-wing-child-name')?.textContent).toBe('子代理');
    expect(card0.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 读取 foo.js');

    // Updating toolDetail invalidates cache and refreshes displayed action
    bgModel = {
      ...bgModel,
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', status: 'working', toolName: 'edit_file', toolDetail: '编辑 bar.css' }],
    };
    refreshWingContainer(host, { bgEntries: [bg] });
    const card1 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card1).not.toBe(card0);
    expect(card1.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 编辑 bar.css');

    // Updating role invalidates cache and refreshes displayed name
    bgModel = {
      ...bgModel,
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', role: 'Swarm Worker (ui-verifier)', status: 'working', toolDetail: '编辑 bar.css' }],
    };
    refreshWingContainer(host, { bgEntries: [bg] });
    const card2 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card2).not.toBe(card1);
    expect(card2.querySelector('.seam-wing-child-name')?.textContent).toBe('ui-verifier');

    // Updating name invalidates cache and refreshes displayed name
    bgModel = {
      ...bgModel,
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', role: 'Swarm Worker (ui-verifier)', status: 'working', toolDetail: '编辑 bar.css' }],
    };
    refreshWingContainer(host, { bgEntries: [bg] });
    const card3 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card3).not.toBe(card2);
    expect(card3.querySelector('.seam-wing-child-name')?.textContent).toBe('layout-fixer');

    // Updating task invalidates cache when toolDetail is absent
    bgModel = {
      ...bgModel,
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', status: 'working', task: '检查窄屏布局' }],
    };
    refreshWingContainer(host, { bgEntries: [bg] });
    const card4 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card4).not.toBe(card3);
    expect(card4.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 检查窄屏布局');

    bgModel = {
      ...bgModel,
      subagents: [{ id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', status: 'working', task: '修复卡片边距' }],
    };
    refreshWingContainer(host, { bgEntries: [bg] });
    const card5 = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    expect(card5).not.toBe(card4);
    expect(card5.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 修复卡片边距');

    dom.window.close();
  });
});
