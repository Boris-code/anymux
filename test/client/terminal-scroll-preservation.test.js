import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';
import {
  captureTerminalScrollAnchor,
  installClearScrollbackScrollFix,
  resolveRestoredViewportY,
  syncXtermViewportScroll,
} from '../../plugins/workbench/client/terminal/scroll-preservation.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const XTERM_JS_PATH = resolve(__dirname, '../../plugins/terminal/client/vendor/xterm/xterm.js');
const xtermSource = readFileSync(XTERM_JS_PATH, 'utf8');

const target = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c-scroll' };

function encodeSnapshotBinary({ paneId, seq, cols, rows, text, historyTotal = 0, historyLines = 0 }) {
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

function sendLayout(socket, { windowCols = 120, windowRows = 30, zoomed = false, activePaneId = '%1', panes = null, tree = null } = {}) {
  const defaultPanes = panes || [
    { id: '%1', index: 0, active: activePaneId === '%1', width: zoomed && activePaneId === '%1' ? 120 : 40, height: zoomed && activePaneId === '%1' ? 30 : 15, cwd: '/srv/agy', command: 'agy' },
    { id: '%2', index: 1, active: activePaneId === '%2', width: zoomed && activePaneId === '%2' ? 120 : 40, height: zoomed && activePaneId === '%2' ? 30 : 15, cwd: '/srv/bash', command: 'bash' },
  ];
  const defaultTree = tree || {
    type: 'split',
    dir: 'row',
    width: windowCols,
    height: windowRows,
    children: [
      { type: 'pane', paneId: '%1', width: defaultPanes[0].width, height: defaultPanes[0].height },
      { type: 'pane', paneId: '%2', width: defaultPanes[1].width, height: defaultPanes[1].height },
    ],
  };
  socket.onmessage({ data: JSON.stringify({
    type: 'layout',
    windowId: '@1',
    windowCols,
    windowRows,
    zoomed,
    activePaneId,
    layoutString: 'mock',
    tree: defaultTree,
    panes: defaultPanes,
  }) });
}

function writeAsync(term, data) {
  return new Promise((resolveDone) => term.write(data, resolveDone));
}

function makeFakeBuffer(linesText, cols = 120, rows = 30, viewportY = 0) {
  const baseY = Math.max(0, linesText.length - rows);
  return {
    type: 'normal',
    baseY,
    viewportY,
    length: linesText.length,
    getLine: (idx) => {
      if (idx < 0 || idx >= linesText.length) return null;
      return { translateToString: () => linesText[idx] };
    },
  };
}

function createRealXtermClass(win) {
  win.requestAnimationFrame = (fn) => win.setTimeout(fn, 0);
  win.cancelAnimationFrame = (id) => win.clearTimeout(id);
  win.matchMedia = () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  });
  if (win.HTMLCanvasElement) {
    win.HTMLCanvasElement.prototype.getContext = () => null;
  }
  const m = { exports: {} };
  const loader = new Function(
    'module',
    'exports',
    'define',
    'window',
    'self',
    'document',
    'navigator',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    xtermSource,
  );
  loader(
    m,
    m.exports,
    undefined,
    win,
    win,
    win.document,
    win.navigator,
    win.getComputedStyle.bind(win),
    win.requestAnimationFrame.bind(win),
    win.cancelAnimationFrame.bind(win),
  );
  const RealTerminal = m.exports.Terminal;
  const terminals = [];
  const syncDims = (term, cols, rows) => {
    const core = term._core;
    if (core?._charSizeService) {
      core._charSizeService.measure = () => {};
      try {
        Object.defineProperties(core._charSizeService, {
          width: { configurable: true, get: () => 8.4 },
          height: { configurable: true, get: () => 18 },
          hasValidSize: { configurable: true, get: () => true },
        });
      } catch { /* ignore */ }
    }
    const dims = core?._renderService?.dimensions;
    if (dims) {
      dims.css.cell.width = 8.4;
      dims.css.cell.height = 18;
      dims.css.canvas.width = Math.round(cols * 8.4);
      dims.css.canvas.height = Math.round(rows * 18);
      dims.device.cell.width = 8.4;
      dims.device.cell.height = 18;
      dims.device.canvas.width = dims.css.canvas.width;
      dims.device.canvas.height = dims.css.canvas.height;
    }
  };
  return {
    terminals,
    Terminal: class PatchedXterm extends RealTerminal {
      constructor(opts = {}) {
        super(opts);
        terminals.push(this);
      }
      open(parent) {
        super.open(parent);
        syncDims(this, this.cols, this.rows);
        this._core?._viewport?._sync?.(this._core._bufferService.buffer.ydisp);
      }
      resize(cols, rows) {
        super.resize(cols, rows);
        syncDims(this, cols, rows);
      }
    },
  };
}

function realXtermFixture() {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test' });
  const win = dom.window;
  const sockets = [];
  const { Terminal, terminals } = createRealXtermClass(win);
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  win.Terminal = Terminal;
  win.WebSocket = Socket;
  win.FitAddon = { FitAddon: class { activate() {} dispose() {} fit() {} } };
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };
  win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
  win.Auth = { wsTokenParam: () => 'token=secret' };
  win.Api = { nodeUrl: (server, path) => '/n/' + server + path };
  win.MobileUI = { isMobile: () => false };
  const host = win.document.getElementById('host');
  Object.defineProperties(host, { clientWidth: { configurable: true, value: 1100 }, clientHeight: { configurable: true, value: 640 } });
  return { dom, win, host, sockets, terminals, close: () => dom.window.close() };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('scroll-preservation helpers', () => {
  afterEach(() => vi.useRealTimers());

  it('captures anchor lines and resolves exact, reflowed, and truncated positions without clamping to 0', () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `AGY-STEP-${String(i).padStart(4, '0')} conversation turn output payload`);
    const buf = makeFakeBuffer(lines, 120, 30, 600);
    const term = { cols: 120, rows: 30, buffer: { active: buf } };
    const anchor = captureTerminalScrollAnchor(term, { locked: true });
    expect(anchor.atBottom).toBe(false);
    expect(anchor.fromBottom).toBe(570);
    expect(anchor.anchorLines.length).toBeGreaterThan(0);

    // Same width after new lines appended: anchor finds the exact line shifted down slightly
    const grownLines = [...lines, ...Array.from({ length: 10 }, (_, k) => `NEW-OUTPUT-${k}`)];
    const grownBuf = makeFakeBuffer(grownLines, 120, 30, 0);
    expect(resolveRestoredViewportY(anchor, grownBuf, 120, 30)).toBe(600);

    // Truncated snapshot where nextBaseY < anchor.fromBottom: uses ratio instead of clamping to 0
    const truncAnchor = { ...anchor, anchorLines: [] };
    const truncBuf = makeFakeBuffer(lines.slice(-400), 120, 30, 0); // nextBaseY = 370 < 570
    const truncY = resolveRestoredViewportY(truncAnchor, truncBuf, 120, 30);
    expect(truncY).toBeGreaterThan(150);
    expect(truncY).toBeLessThan(250);

    // Alternate screen returns null anchor
    expect(captureTerminalScrollAnchor({ cols: 80, rows: 24, buffer: { active: { type: 'alternate', baseY: 0, viewportY: 0 } } })).toBeNull();
  });
});

describe('real xterm.js scroll preservation regressions', () => {
  afterEach(() => vi.useRealTimers());

  it('Root Cause #1: preserves 1-line upward scroll across Cockpit unzoom shrink and back-to-back snapshots without history-expand storm', async () => {
    const f = realXtermFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 30, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
      }) });
      session.stageMode = 'cockpit';
      sendLayout(socket, { windowCols: 120, windowRows: 30, zoomed: true, activePaneId: '%1' });

      const wrappedLines = Array.from({ length: 220 }, (_, i) =>
        `\x1b[37mAGY-ROW-${String(i).padStart(3, '0')}: ` + 'x'.repeat(145),
      ).join('\r\n');
      const snapWide = `\x1bc${wrappedLines}\r\nPROMPT> `;
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 120, rows: 30, historyLines: 500, historyTotal: 900, text: snapWide }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 1, cols: 40, rows: 15, text: 'other pane' }) });
      await waitFor(() => Boolean(session.panes.get('%1')?.hydrated && session.panes.get('%2')?._pendingSnapshot));
      expect(session.panes.get('%2')?.term).toBeNull();

      const entry1 = session.panes.get('%1');
      const term1 = entry1.term;
      const preSwitchBaseY = term1.buffer.active.baseY;
      expect(preSwitchBaseY).toBeGreaterThan(200);

      // Scroll up by just 1 line
      term1.scrollToLine(preSwitchBaseY - 1);
      expect(term1.buffer.active.viewportY).toBe(preSwitchBaseY - 1);

      // Switch to %2 in Cockpit mode: %1 is detached and skips offstage layout resize (stays 120x30)
      session.selectPane('%2');
      sendLayout(socket, { windowCols: 120, windowRows: 30, zoomed: true, activePaneId: '%2' });
      expect(entry1.el.isConnected).toBe(false);
      expect(term1.cols).toBe(120);
      expect(term1.rows).toBe(30);

      // Switch back to %1: sends Snapshot #1 (40x15 unmute) then Snapshot #2 (120x30 zoom)
      socket.sent.length = 0;
      session.selectPane('%1');
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 2, cols: 40, rows: 15, historyLines: 1400, historyTotal: 2500, text: snapWide }) });
      sendLayout(socket, { windowCols: 120, windowRows: 30, zoomed: true, activePaneId: '%1' });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 3, cols: 120, rows: 30, historyLines: 500, historyTotal: 900, text: snapWide }) });
      await waitFor(() => entry1.hydrated && !entry1.restoring && entry1.lastSeq === 3);

      expect(term1.cols).toBe(120);
      expect(term1.rows).toBe(30);
      expect(term1.buffer.active.viewportY).toBe(preSwitchBaseY - 1);
      expect(socket.sent.some((m) => m.type === 'resync' && m.historyLines === 5000)).toBe(false);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('Root Cause #1b: preserves proportional scroll on history-truncated snapshot without jumping to 0', async () => {
    const f = realXtermFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 80, windowRows: 24, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
      }) });
      sendLayout(socket, {
        windowCols: 80, windowRows: 24, zoomed: false, activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 80, height: 24, command: 'agy' }],
        tree: { type: 'pane', paneId: '%1', width: 80, height: 24 },
      });

      const longPayload = Array.from({ length: 1200 }, (_, i) => `HIST-LINE-${i}`).join('\r\n');
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 80, rows: 24, historyLines: 1200, historyTotal: 1200, text: `\x1bc${longPayload}` }) });
      await waitFor(() => session.panes.get('%1')?.hydrated);

      const term1 = session.panes.get('%1').term;
      term1.scrollToLine(Math.floor(term1.buffer.active.baseY / 2));
      const midRatio = term1.buffer.active.viewportY / term1.buffer.active.baseY;
      expect(midRatio).toBeGreaterThan(0.4);

      // Snapshot arrives capped at ~300 lines (< previous fromBottom ~588)
      const cappedPayload = Array.from({ length: 300 }, (_, i) => `CAPPED-LINE-${i}`).join('\r\n');
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 2, cols: 80, rows: 24, historyLines: 276, historyTotal: 1200, text: `\x1bc${cappedPayload}` }) });
      await waitFor(() => session.panes.get('%1')?.hydrated && session.panes.get('%1')?.lastSeq === 2);

      const restoredY = term1.buffer.active.viewportY;
      expect(restoredY).toBeGreaterThan(100);
      expect(restoredY).toBeLessThan(term1.buffer.active.baseY);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('Root Cause #2: repairs stale Viewport._latestYDisp across resize so scrolling does not teleport upward', async () => {
    const f = realXtermFixture();
    const host = f.win.document.createElement('div');
    f.win.document.body.append(host);
    const term = new f.win.Terminal({ cols: 120, rows: 30, scrollback: 10000 });
    term.open(host);
    try {
      await writeAsync(term, Array.from({ length: 200 }, (_, i) => `init-${i}`).join('\r\n'));
      // Trigger scroll up & down so Viewport._handleScroll populates _latestYDisp
      term.scrollLines(-5);
      term.scrollToBottom();
      // Subsequent live output advances ybase/ydisp while leaving _latestYDisp stale at old position
      await writeAsync(term, '\r\n' + Array.from({ length: 300 }, (_, i) => `grow-${i}`).join('\r\n'));
      const beforeYdisp = term.buffer.active.viewportY;
      expect(beforeYdisp).toBe(term.buffer.active.baseY);

      // Simulate shrink resize followed by syncXtermViewportScroll (what SeamWindowSession._resizePaneTerminal does)
      term.resize(40, 15);
      syncXtermViewportScroll(term);

      const vp = term._core._viewport;
      expect(vp._latestYDisp).toBeUndefined();
      expect(Math.round(vp._scrollableElement.getScrollPosition().scrollTop)).toBe(Math.round(term.buffer.active.viewportY * 18));

      const afterResizeY = term.buffer.active.viewportY;
      term.scrollLines(-3);
      expect(term.buffer.active.viewportY).toBe(afterResizeY - 3);
    } finally {
      term.dispose();
      f.close();
    }
  });

  it('Root Cause #3: resets isUserScrolling on CSI 3J so redrawn agy output does not stay pinned at line 0', async () => {
    const f = realXtermFixture();
    const host = f.win.document.createElement('div');
    f.win.document.body.append(host);
    const term = new f.win.Terminal({ cols: 80, rows: 24, scrollback: 10000 });
    term.open(host);
    const cleanup = installClearScrollbackScrollFix(term);
    try {
      await writeAsync(term, Array.from({ length: 180 }, (_, i) => `turn-${i}`).join('\r\n'));
      term.scrollLines(-5);
      expect(term._core._bufferService.isUserScrolling).toBe(true);

      // App sends CSI 3J (clear scrollback) + full screen redraw (200 lines)
      const redraw = '\x1b[3J\x1b[2J\x1b[H' + Array.from({ length: 200 }, (_, i) => `redrawn-${i}`).join('\r\n');
      await writeAsync(term, redraw);

      expect(term._core._bufferService.isUserScrolling).toBe(false);
      expect(term.buffer.active.baseY).toBeGreaterThan(100);
      expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
    } finally {
      cleanup();
      term.dispose();
      f.close();
    }
  });

  it('preserves scroll across setParked(true/false) and setVisible(false/true), and clears locked anchor on user wheel', async () => {
    const f = realXtermFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 80, windowRows: 24, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
      }) });
      sendLayout(socket, {
        windowCols: 80, windowRows: 24, zoomed: false, activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 80, height: 24, command: 'agy' }],
        tree: { type: 'pane', paneId: '%1', width: 80, height: 24 },
      });
      const payload = Array.from({ length: 300 }, (_, i) => `LINE-${String(i).padStart(3, '0')} conversation body text`).join('\r\n');
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 80, rows: 24, historyLines: 276, historyTotal: 276, text: `\x1bc${payload}` }) });
      await waitFor(() => session.panes.get('%1')?.hydrated);

      const entry = session.panes.get('%1');
      entry.term.scrollToLine(180);
      expect(entry.term.buffer.active.viewportY).toBe(180);

      // Switching window away via setVisible(false) / setParked(true) -> simulated browser jump -> restore
      session.setVisible(false);
      entry.term.scrollToTop();
      expect(entry.term.buffer.active.viewportY).toBe(0);
      session.setVisible(true);
      await waitFor(() => entry.term.buffer.active.viewportY === 180);
      expect(entry.term.buffer.active.viewportY).toBe(180);

      // Same across setParked(true -> false) with minor resize while parked
      session.setParked(true);
      entry.term.scrollToTop();
      session.setParked(false);
      await waitFor(() => entry.term.buffer.active.viewportY === 180);
      expect(entry.term.buffer.active.viewportY).toBe(180);

      // User wheel clears any locked anchor
      entry.scrollAnchor = { atBottom: false, fromBottom: 50, viewportY: 200, baseY: 250, ratio: 0.8, cols: 80, rows: 24, anchorLines: [], locked: true, lockUntil: 0 };
      entry.body.dispatchEvent(new f.win.WheelEvent('wheel', { deltaY: 120, bubbles: true }));
      expect(entry.scrollAnchor).toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });
});
