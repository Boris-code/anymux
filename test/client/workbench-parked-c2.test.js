import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';
import { createWorkbench } from '../../plugins/workbench/client/index.js';

function encodeSnapshotBinary({ paneId = '%1', seq = 0, cols = 120, rows = 40, text = '' } = {}) {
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

function makeSessionFixture({ isMobile = false, hostWidth = 1280, hostHeight = 760 } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'https://panel.test/',
  });
  const win = dom.window;
  const host = win.document.getElementById('host');
  let mobileFlag = isMobile;
  Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => hostWidth });
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => hostHeight });
  const sockets = [];
  const terminals = [];

  win.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  };

  win.Terminal = class {
    constructor(opts = {}) {
      this.options = { ...opts };
      this.cols = 80;
      this.rows = 24;
      this.modes = { mouseTrackingMode: 'none' };
      this.buffer = { active: { type: 'normal', baseY: 0, viewportY: 0, cursorY: 0, length: 24, getLine: () => null } };
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      this.resizeCalls = [];
      this._core = {
        coreService: { triggerDataEvent() {} },
        _renderService: {
          dimensions: { css: { cell: { width: 8, height: 18 } }, device: { cell: { width: 8, height: 18 } } },
        },
      };
      terminals.push(this);
    }
    open(el) {
      this.element = win.document.createElement('div');
      this.element.className = 'xterm';
      this.textarea = win.document.createElement('textarea');
      this.element.append(this.textarea);
      el.append(this.element);
    }
    loadAddon() {}
    onData() { return { dispose() {} }; }
    onBinary() { return { dispose() {} }; }
    onTitleChange() { return { dispose() {} }; }
    onRender() { return { dispose() {} }; }
    onScroll() { return { dispose() {} }; }
    onWriteParsed() { return { dispose() {} }; }
    attachCustomKeyEventHandler() {}
    attachCustomWheelEventHandler() {}
    scrollLines() {}
    scrollToLine() {}
    scrollToBottom() {}
    clearSelection() {}
    getSelection() { return ''; }
    reset() {}
    write(_d, cb) { cb?.(); }
    resize(c, r) { this.cols = c; this.rows = r; this.resizeCalls.push([c, r]); }
    refresh() {}
    focus() {}
    dispose() { this.disposed = true; }
  };

  win.Api = { nodeUrl: (_s, p) => p };
  win.MobileUI = { isMobile: () => mobileFlag };
  win.Theme = { getTerminalTheme: () => ({}), getTerminalTypography: () => ({ fontSize: 13 }), getColorScheme: () => 'dark' };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };

  return {
    dom,
    win,
    host,
    sockets,
    terminals,
    setMobile(v) { mobileFlag = Boolean(v); },
    close() { dom.window.close(); },
  };
}

function emitReady(socket, { parkedStage = true, soloClient = true, sizeLease = 'owner', stageLayout = true, multiClientLayout = true, paneLevelLease = true } = {}) {
  socket.onmessage({
    data: JSON.stringify({
      type: 'ready',
      protocol: 1,
      instanceId: '1:1',
      sizeLease,
      soloClient,
      stageLayout,
      parkedStage,
      multiClientLayout,
      paneLevelLease,
    }),
  });
}

function emitC2Layout(socket, {
  stagePaneIds = ['%1'],
  activePaneId = '%1',
  panes = null,
  windowCols = 148,
  windowRows = 40,
  zoomed = false,
} = {}) {
  const stageSet = new Set(stagePaneIds);
  const allPanes = panes || [
    { id: '%1', index: 0, logicalOrder: 0, x: 0, y: 0, width: 148, height: 40, active: activePaneId === '%1', command: 'agy', parked: !stageSet.has('%1'), physicalWindowId: stageSet.has('%1') ? '@0' : '@41' },
    { id: '%2', index: 1, logicalOrder: 1, x: 0, y: 0, width: 148, height: 40, active: activePaneId === '%2', command: 'claude', parked: !stageSet.has('%2'), physicalWindowId: stageSet.has('%2') ? '@0' : '@42' },
    { id: '%3', index: 2, logicalOrder: 2, x: 0, y: 0, width: 148, height: 40, active: activePaneId === '%3', command: 'codex', parked: !stageSet.has('%3'), physicalWindowId: stageSet.has('%3') ? '@0' : '@43' },
  ];
  const stageTree = stagePaneIds.length === 1
    ? { type: 'pane', paneId: stagePaneIds[0], x: 0, y: 0, width: windowCols, height: windowRows }
    : {
        type: 'split',
        dir: 'row',
        width: windowCols,
        height: windowRows,
        children: stagePaneIds.map((pid, idx) => ({
          type: 'pane',
          paneId: pid,
          x: idx * Math.floor(windowCols / stagePaneIds.length),
          y: 0,
          width: Math.floor(windowCols / stagePaneIds.length),
          height: windowRows,
        })),
      };
  socket.onmessage({
    data: JSON.stringify({
      type: 'layout',
      windowId: '@0',
      windowCols,
      windowRows,
      zoomed,
      activePaneId,
      layoutString: `c2:${stagePaneIds.join(',')}`,
      stagePaneIds,
      tree: stageTree,
      panes: allPanes,
    }),
  });
}

const baseTarget = { serverId: 'local', instanceId: '1:1', sessionId: '$0', windowId: '@0', clientId: 'c1' };

describe('Option C2 frontend integration', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto-enters cockpit for parked windows, uses stage-switch (never zoom-pane), and preserves parked pane full size without skipping resize', async () => {
    const f = makeSessionFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target: baseTarget });
    await session.ready;
    const socket = f.sockets[0];

    emitReady(socket, { parkedStage: true });
    emitC2Layout(socket, { stagePaneIds: ['%1'], activePaneId: '%1' });
    for (const id of ['%1', '%2', '%3']) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 1, cols: 148, rows: 40, text: id }) });
    }

    expect(session.parkedStageSupported).toBe(true);
    expect(session.stageMode).toBe('cockpit');
    expect(session.serverStagePaneIds).toEqual(['%1']);
    expect(session.getStageViewState().panes.map((p) => [p.id, p.parked, p.physicalWindowId])).toEqual([
      ['%1', false, '@0'],
      ['%2', true, '@42'],
      ['%3', true, '@43'],
    ]);
    // Never sends zoom-pane on C2 windows
    expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

    // Parked panes are NOT subject to the legacy _shouldSkipOffstageLayoutResize workaround
    const parkedEntry = session.panes.get('%2');
    expect(session._shouldSkipOffstageLayoutResize(parkedEntry, { width: 148, height: 40 })).toBe(false);

    // Switching to parked card %2 sends stage-switch instead of zoom-pane
    socket.sent.length = 0;
    session.selectPane('%2');
    expect(socket.sent).toContainEqual({ type: 'stage-switch', paneId: '%2' });
    expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

    // Stale pre-switch layout echo does not bounce activePaneId back to %1 while _pendingStageSwitch is active
    emitC2Layout(socket, { stagePaneIds: ['%1'], activePaneId: '%1' });
    expect(session.activePaneId).toBe('%2');

    // Confirmed layout frame clears _pendingStageSwitch
    emitC2Layout(socket, { stagePaneIds: ['%2'], activePaneId: '%2' });
    expect(session._pendingStageSwitch).toBeNull();
    expect(session.activePaneId).toBe('%2');

    session.dispose();
    f.close();
  });

  it('evacuates extra unparked panes on cockpit hot-migration, joins/parks/swaps stage splits cleanly without sync-stage-panes, and joins back on Tile', async () => {
    const f = makeSessionFixture();
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: baseTarget,
      stageMode: 'cockpit',
      hasSavedStageView: true,
    });
    await session.ready;
    const socket = f.sockets[0];

    emitReady(socket, { parkedStage: true });
    // Existing pre-migration window: all 3 panes still physically on @0
    emitC2Layout(socket, { stagePaneIds: ['%1', '%2', '%3'], activePaneId: '%1' });
    for (const id of ['%1', '%2', '%3']) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 1, cols: 48, rows: 40, text: id }) });
    }
    // Zero-downtime hot migration automatically evacuates offstage panes
    expect(socket.sent).toContainEqual({ type: 'evacuate-offstage', keepPaneIds: ['%1'] });
    expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

    // Server confirms evacuation
    socket.sent.length = 0;
    emitC2Layout(socket, { stagePaneIds: ['%1'], activePaneId: '%1' });

    // Drag-in %2 to right of %1 sends stage-join (horizontal, before=false) and NEVER sync-stage-panes
    session.splitPaneIntoStage('%2', 'right', '%1');
    expect(socket.sent).toContainEqual({ type: 'stage-join', paneId: '%2', anchorPaneId: '%1', direction: 'horizontal' });
    expect(socket.sent.some((m) => m.type === 'sync-stage-panes')).toBe(false);

    // Server confirms 2-pane stage split
    emitC2Layout(socket, { stagePaneIds: ['%1', '%2'], activePaneId: '%2' });

    // Center drop of parked %3 onto %2 sends targeted slot stage-switch
    socket.sent.length = 0;
    session.handleStageDrop({ sourcePaneId: '%3', targetPaneId: '%2', zone: 'center' });
    expect(socket.sent).toContainEqual({ type: 'stage-switch', paneId: '%3', targetPaneId: '%2' });

    emitC2Layout(socket, { stagePaneIds: ['%1', '%3'], activePaneId: '%3' });

    // Unstaging %3 sends stage-park
    socket.sent.length = 0;
    session.unstagePane('%3');
    expect(socket.sent).toContainEqual({ type: 'stage-park', paneId: '%3' });

    emitC2Layout(socket, { stagePaneIds: ['%1'], activePaneId: '%1' });

    // Switching Cockpit -> Tile joins readable parked panes back via stage-join
    socket.sent.length = 0;
    session.setStageMode('tile');
    const joinMsgs = socket.sent.filter((m) => m.type === 'stage-join');
    expect(joinMsgs.map((m) => m.paneId)).toEqual(['%2', '%3']);
    expect(joinMsgs[0].direction).toBe('horizontal');
    expect(joinMsgs[1].direction).toBe('vertical');

    session.dispose();
    f.close();
  });

  it('routes mobile and ribbon parked-pane resizes to resize-backing-pane without touching @0', async () => {
    vi.useFakeTimers();
    const f = makeSessionFixture({ isMobile: true, hostWidth: 400, hostHeight: 680 });
    const session = new SeamWindowSession(f.win, { container: f.host, target: baseTarget });
    Object.defineProperty(session.treeHost, 'clientWidth', { configurable: true, get: () => 400 });
    Object.defineProperty(session.treeHost, 'clientHeight', { configurable: true, get: () => 680 });
    await session.ready;
    const socket = f.sockets[0];

    emitReady(socket, { parkedStage: true, soloClient: false, sizeLease: 'follow-peer' });
    emitC2Layout(socket, { stagePaneIds: ['%1'], activePaneId: '%1', windowCols: 148, windowRows: 40 });
    for (const id of ['%1', '%2', '%3']) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 1, cols: 148, rows: 40, text: id }) });
    }

    socket.sent.length = 0;
    session.selectPane('%2');
    await vi.advanceTimersByTimeAsync(60);

    // Mobile viewing parked pane %2 sends resize-backing-pane (NOT resize-window or zoom-pane)
    const backingResizes = socket.sent.filter((m) => m.type === 'resize-backing-pane' && m.paneId === '%2');
    expect(backingResizes.length).toBe(1);
    expect(backingResizes[0].cols).toBeLessThan(60);
    expect(socket.sent.some((m) => m.type === 'resize-window')).toBe(false);
    expect(socket.sent.some((m) => m.type === 'zoom-pane')).toBe(false);

    // Desktop Ribbon mode also routes parked pane resizes to resize-backing-pane
    f.setMobile(false);
    session.soloClient = true;
    session.sizeLease = 'owner';
    session.setStageMode('ribbon');
    // Mock ribbon column element box size for parked pane %3
    const pane3El = session.panes.get('%3').el;
    Object.defineProperty(pane3El, 'clientWidth', { configurable: true, get: () => 816 });
    Object.defineProperty(pane3El, 'clientHeight', { configurable: true, get: () => 580 });
    socket.sent.length = 0;
    session.fit();
    await vi.advanceTimersByTimeAsync(60);
    const ribbonResize = socket.sent.find((m) => m.type === 'resize-backing-pane' && m.paneId === '%3');
    expect(ribbonResize).toEqual({ type: 'resize-backing-pane', paneId: '%3', cols: 100, rows: 30 });

    session.dispose();
    f.close();
  });

  it('preserves legacy zoom-pane fallback when talking to an older remote node without parkedStage', async () => {
    const f = makeSessionFixture();
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: baseTarget,
      stageMode: 'cockpit',
      hasSavedStageView: true,
    });
    await session.ready;
    const socket = f.sockets[0];

    emitReady(socket, { parkedStage: false });
    emitC2Layout(socket, { stagePaneIds: ['%1', '%2', '%3'], activePaneId: '%1', zoomed: true });
    for (const id of ['%1', '%2', '%3']) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 1, cols: 148, rows: 40, text: id }) });
    }

    socket.sent.length = 0;
    session.selectPane('%2');
    expect(socket.sent).toContainEqual({ type: 'zoom-pane', paneId: '%2', zoomed: true });
    expect(socket.sent.some((m) => m.type === 'stage-switch')).toBe(false);

    session.dispose();
    f.close();
  });

  it('passes mode: standalone + stage grid on C2 add-pane and enforces default warm-cache cap=4 & 5m full eviction', async () => {
    vi.useFakeTimers();
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
      url: 'https://panel.test/',
    });
    const win = dom.window;
    const posts = [];
    const sessions = [];
    win.Api = {
      nodeUrl: (_s, p) => p,
      get: vi.fn(async () => ({ available: true, protocol: 1 })),
      post: vi.fn(async (url, body) => {
        posts.push({ url, body });
        return { id: '%99', parked: false, physicalWindowId: '@1' };
      }),
    };
    win.Router = { go: vi.fn() };
    win.MobileUI = { isMobile: () => false };

    class FakeSession {
      constructor(_g, opts) {
        this.options = opts;
        this.target = opts.target;
        this.status = 'live';
        this.context = { ...opts.target, paneId: '%1' };
        this.parkedStageSupported = true;
        this.ready = Promise.resolve();
        this.disposed = false;
        this.parked = false;
        sessions.push(this);
      }
      measureStageTargetGrid() { return { cols: 148, rows: 63 }; }
      getPaneLayoutSize() { return { width: 10, height: 40 }; } // narrow! must be ignored under C2 standalone
      requestContext() { return Promise.resolve(this.context); }
      setParked(v) { this.parked = v; }
      setVisible() {}
      setActivity() {}
      fit() {}
      focus() {}
      dispose() { this.disposed = true; }
    }

    const wb = createWorkbench(win, { storageScope: 'c2-warm-defaults-test', Session: FakeSession });
    const host = win.document.getElementById('host');
    const views = [];
    for (let i = 1; i <= 6; i++) {
      views.push(await wb.create({
        serverId: 'local',
        instanceId: '1:1',
        sessionId: '$0',
        windowId: '@' + i,
        title: 'w' + i,
      }));
    }

    // Mount view 1 and invoke add-pane with mode: standalone -> sends mode:'standalone' + stage cols/rows without narrow split guessing
    await wb.render('local', views[0].id, { container: host });
    await sessions[0].options.onAction('add-pane', { paneId: '%1', kind: 'terminal', mode: 'standalone', label: '' });
    expect(posts.at(-1)).toEqual({
      url: '/api/workspace/windows/%401/panes',
      body: { paneId: '%1', direction: 'horizontal', mode: 'standalone', cols: 148, rows: 63 },
    });

    // Visit all 6 views sequentially -> default maxWarmViews=4 evicts the oldest parked view (@1) immediately
    for (let i = 1; i < views.length; i++) {
      await wb.render('local', views[i].id, { container: host });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sessions[0].disposed).toBe(true);
    expect(wb.isWarm(views[0].id)).toBe(false);
    // Views 2..5 (4 warm) + mounted view 6 are warm right now
    expect(views.slice(1).every((v) => wb.isWarm(v.id))).toBe(true);

    // Advance 5m -> ALL parked views (including the 1 hot slot) are evicted so xterm & warm WS aren't pinned indefinitely
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 2_000);
    for (let i = 1; i <= 4; i++) {
      expect(sessions[i].disposed).toBe(true);
      expect(wb.isWarm(views[i].id)).toBe(false);
    }
    // Currently mounted view 6 stays alive
    expect(sessions[5].disposed).toBe(false);
    expect(wb.isWarm(views[5].id)).toBe(true);

    wb.dispose();
    dom.window.close();
  });
});
