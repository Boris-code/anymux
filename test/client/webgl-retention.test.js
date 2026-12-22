import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  HIDDEN_WEBGL_DISPOSE_DELAY_MS,
  MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS,
  createHiddenWebglRetentionRegistry,
} from '../../plugins/workbench/client/terminal/webgl-retention.js';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';

function encodeSnapshotBinary({ paneId = '%1', seq = 0, cols = 80, rows = 24, historyLines = 0, historyTotal = 0, text = '' } = {}) {
  const payload = new TextEncoder().encode(text);
  const buf = new ArrayBuffer(21 + payload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 0x02);
  view.setUint32(1, Number(String(paneId).replace('%', '')), false);
  view.setUint32(5, seq, false);
  view.setUint16(9, cols, false);
  view.setUint16(11, rows, false);
  view.setUint32(13, historyLines, false);
  view.setUint32(17, historyTotal, false);
  new Uint8Array(buf, 21).set(payload);
  return buf;
}

function makeFixture() {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'https://panel.test/',
  });
  const win = dom.window;
  const host = win.document.getElementById('host');
  Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => 1200 });
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => 720 });
  const sockets = [];
  const addons = [];
  const loseContextCalls = [];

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

  win.WebglAddon = {
    WebglAddon: class {
      constructor() {
        this.disposed = false;
        this._loss = [];
        addons.push(this);
      }
      onContextLoss(fn) { this._loss.push(fn); }
      dispose() { this.disposed = true; }
    },
  };

  win.Terminal = class {
    constructor(opts = {}) {
      this.options = { ...opts };
      this.cols = 80;
      this.rows = 24;
      this.modes = { mouseTrackingMode: 'none' };
      this.buffer = { active: { type: 'normal', baseY: 0, viewportY: 0, cursorY: 0, length: 24, getLine: () => null } };
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      this.loseContext = vi.fn(() => loseContextCalls.push(this));
      const canvas = { width: 800, height: 600, isConnected: true };
      const gl = {
        canvas,
        isContextLost: () => false,
        getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext: this.loseContext } : null),
      };
      this._core = {
        coreService: { triggerDataEvent() {} },
        _renderService: {
          dimensions: { css: { cell: { width: 8.4, height: 18 } }, device: { canvas: { width: 800, height: 600 } } },
          _renderer: { value: { _canvas: canvas, _gl: gl, handleDevicePixelRatioChange: vi.fn(), handleResize: vi.fn() } },
        },
      };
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
    resize(c, r) { this.cols = c; this.rows = r; }
    refresh() {}
    focus() {}
    dispose() { this.disposed = true; }
  };

  win.Api = { nodeUrl: (_s, p) => p };
  win.MobileUI = { isMobile: () => false };
  win.Theme = { getTerminalTheme: () => ({}), getTerminalTypography: () => ({ fontSize: 13 }), getColorScheme: () => 'dark' };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };

  return {
    dom,
    win,
    host,
    sockets,
    addons,
    loseContextCalls,
    close() { dom.window.close(); },
  };
}

function hydrateFourPaneTile(socket) {
  socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '1:1', sizeLease: 'owner', soloClient: true }) });
  socket.onmessage({
    data: JSON.stringify({
      type: 'layout',
      windowId: '@0',
      windowCols: 140,
      windowRows: 40,
      zoomed: false,
      activePaneId: '%1',
      layoutString: '4-pane',
      tree: {
        type: 'split',
        dir: 'row',
        width: 140,
        height: 40,
        children: [
          { type: 'pane', paneId: '%1', x: 0, y: 0, width: 34, height: 40 },
          { type: 'pane', paneId: '%2', x: 35, y: 0, width: 34, height: 40 },
          { type: 'pane', paneId: '%3', x: 70, y: 0, width: 34, height: 40 },
          { type: 'pane', paneId: '%4', x: 105, y: 0, width: 35, height: 40 },
        ],
      },
      panes: [
        { id: '%1', index: 0, x: 0, y: 0, width: 34, height: 40, active: true, command: 'zsh' },
        { id: '%2', index: 1, x: 35, y: 0, width: 34, height: 40, active: false, command: 'zsh' },
        { id: '%3', index: 2, x: 70, y: 0, width: 34, height: 40, active: false, command: 'zsh' },
        { id: '%4', index: 3, x: 105, y: 0, width: 35, height: 40, active: false, command: 'zsh' },
      ],
    }),
  });
  for (const paneId of ['%1', '%2', '%3', '%4']) {
    socket.onmessage({ data: encodeSnapshotBinary({ paneId, seq: 1, cols: 34, rows: 40, text: paneId }) });
  }
}

describe('WebGL retention & P0 #2 WebView memory caps', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retains across rapid A↔B toggle within grace period and fully disposes after 5–8s grace delay', () => {
    vi.useFakeTimers();
    expect(MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS).toBe(2);
    expect(HIDDEN_WEBGL_DISPOSE_DELAY_MS).toBeGreaterThanOrEqual(5_000);
    expect(HIDDEN_WEBGL_DISPOSE_DELAY_MS).toBeLessThanOrEqual(8_000);

    const registry = createHiddenWebglRetentionRegistry();
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const canvasA = { width: 1000, height: 600 };

    // Rapid A↔B toggle within 3s keeps context alive without disposal or 0x0 canvas mutation
    registry.retain('@1:%1', { canvas: canvasA, dispose: disposeA });
    vi.advanceTimersByTime(3_000);
    expect(disposeA).not.toHaveBeenCalled();
    expect(canvasA.width).toBe(1000);
    const taken = registry.take('@1:%1');
    expect(taken?.canvas).toBe(canvasA);
    vi.advanceTimersByTime(10_000);
    expect(disposeA).not.toHaveBeenCalled();

    // Staying hidden past grace delay triggers full disposal even without a canvas reference
    registry.retain('@1:%1', { canvas: canvasA, dispose: disposeA });
    registry.retain('@2:%2', { canvas: null, dispose: disposeB });
    expect(registry.size).toBe(2);
    vi.advanceTimersByTime(HIDDEN_WEBGL_DISPOSE_DELAY_MS);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);

    // trim() enforces dynamic live+retained cap cleanly
    const d1 = vi.fn();
    const d2 = vi.fn();
    registry.retain('@3:%1', { dispose: d1 });
    registry.retain('@4:%2', { dispose: d2 });
    registry.trim(1);
    expect(d1).toHaveBeenCalledTimes(1);
    expect(d2).not.toHaveBeenCalled();
    expect(registry.size).toBe(1);
    registry.clear();
    expect(d2).toHaveBeenCalledTimes(1);
  });

  it('caps simultaneous live WebGL contexts to <= 2 in 4-pane Tile mode, prioritizes focused pane, disposes on hide/park, and trims scrollback', async () => {
    const f = makeFixture();
    const registry = createHiddenWebglRetentionRegistry({ maxRetained: 2, disposeDelayMs: 40 });
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: { serverId: 'local', instanceId: '1:1', sessionId: '$0', windowId: '@0', clientId: 'c1' },
      webglRetentionRegistry: registry,
    });
    await session.ready;
    hydrateFourPaneTile(f.sockets[0]);
    await new Promise((r) => setTimeout(r, 20));

    const livePanes = () => [...session.panes.values()].filter((p) => p.webglAddon && !p._retainedWebglKey).map((p) => p.paneId);
    // Strict <= 2 live WebGL contexts, active pane %1 prioritized; %3 and %4 use DOM renderer cleanly
    expect(livePanes().length).toBeLessThanOrEqual(2);
    expect(livePanes()).toContain('%1');
    expect(session.panes.get('%3').webglAddon).toBeNull();
    expect(session.panes.get('%4').webglAddon).toBeNull();

    // Selecting pane %4 promotes %4 to WebGL while keeping simultaneous live WebGL contexts <= 2
    session.selectPane('%4');
    await new Promise((r) => setTimeout(r, 20));
    expect(livePanes().length).toBeLessThanOrEqual(2);
    expect(livePanes()).toContain('%4');
    expect(livePanes()).toContain('%1');

    // Hiding the document/tab via setVisible(false) disposes WebGL + calls WEBGL_lose_context after grace delay
    const addonBeforeHide = session.panes.get('%4').webglAddon;
    const term4 = session.panes.get('%4').term;
    session.setVisible(false);
    expect(registry.size).toBe(2);
    await new Promise((r) => setTimeout(r, 60));
    expect(addonBeforeHide.disposed).toBe(true);
    expect(term4.loseContext).toHaveBeenCalled();
    expect(session.panes.get('%4').webglAddon).toBeNull();

    // Restoring visibility re-attaches WebGL strictly capped to <= 2
    session.setVisible(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(livePanes().length).toBeLessThanOrEqual(2);
    expect(livePanes()).toContain('%4');

    // Expanded scrollback trims back to 2000 when window is parked
    term4.options.scrollback = 10_000;
    session.setParked(true);
    expect(term4.options.scrollback).toBe(2000);

    session.dispose();
    f.close();
  });
});
