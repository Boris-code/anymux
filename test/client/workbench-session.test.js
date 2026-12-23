import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import xterm from '@xterm/headless';
import { SeamWindowSession, decodeWindowBinaryFrame, installTuiWheelHandler } from '../../plugins/workbench/client/seam-window-session.js';
import { applyDomBlockFills } from '../../plugins/workbench/client/terminal/rendering.js';
import { createWorkbench } from '../../plugins/workbench/client/index.js';

const target = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c-test' };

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

function sendLayout(socket, { windowCols = 120, windowRows = 36, zoomed = false, activePaneId = '%1', panes = null, tree = null } = {}) {
  const defaultPanes = panes || [
    { id: '%1', index: 0, active: activePaneId === '%1', width: 60, height: 36, cwd: '/srv/app-one', command: 'claude' },
    { id: '%2', index: 1, active: activePaneId === '%2', width: 59, height: 36, cwd: '/srv/app-two', command: 'bash' },
  ];
  const defaultTree = tree || {
    type: 'split',
    dir: 'row',
    width: 120,
    height: 36,
    children: [
      { type: 'pane', paneId: '%1', width: 60, height: 36 },
      { type: 'pane', paneId: '%2', width: 59, height: 36 },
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

function hydrateWindow(socket, { sizeLease = 'owner', foreignClient = false, activePaneId = '%1' } = {}) {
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
    sizeLease,
    inputAllowed: true,
    foreignClient,
  }) });
  sendLayout(socket, { activePaneId });
  socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 60, rows: 36, text: 'pane1' }) });
  socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 59, rows: 36, text: 'pane2' }) });
}

export function fixture({ runScripts = false, url = 'https://panel.test' } = {}) {
  const dom = new JSDOM('<div id="host"></div>', { url, ...(runScripts ? { runScripts: 'outside-only' } : {}) });
  const win = dom.window;
  const sockets = [];
  const terminals = [];
  class Terminal {
    constructor(options) {
      this.options = options;
      this.cols = 80;
      this.rows = 24;
      this.writes = [];
      this.resets = 0;
      this.scrollListeners = new Set();
      this.writeParsedListeners = new Set();
      this.listeners = {
        scroll: () => { for (const fn of this.scrollListeners) fn(); },
        writeParsed: () => { for (const fn of this.writeParsedListeners) fn(); },
      };
      this.parser = { registerOscHandler: () => ({ dispose() {} }) };
      this._core = {
        coreService: { triggerDataEvent: (data) => this.listeners.data?.(data) },
        _renderService: { dimensions: { css: { cell: { width: 8, height: 18 } } } },
      };
      this.buffer = { active: { viewportY: 0, baseY: 0, type: 'normal', getLine: () => null } };
      this.modes = { mouseTrackingMode: 'none' };
      this.scrolledLines = [];
      this.scrolledToLines = [];
      this.scrolledToBottom = 0;
      terminals.push(this);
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
    attachCustomWheelEventHandler(fn) { this._customWheelHandler = fn; }
    onData(fn) { this.listeners.data = fn; return { dispose() {} }; }
    onBinary(fn) { this.listeners.binary = fn; return { dispose() {} }; }
    onTitleChange(fn) { this.listeners.title = fn; return { dispose() {} }; }
    onWriteParsed(fn) { this.writeParsedListeners.add(fn); return { dispose: () => this.writeParsedListeners.delete(fn) }; }
    onScroll(fn) { this.scrollListeners.add(fn); return { dispose: () => this.scrollListeners.delete(fn) }; }
    scrollLines(n) { this.scrolledLines.push(n); }
    scrollToLine(n) { this.scrolledToLines.push(n); this.buffer.active.viewportY = n; this.listeners.scroll?.(); }
    scrollToBottom() { this.scrolledToBottom += 1; this.buffer.active.viewportY = this.buffer.active.baseY; this.listeners.scroll?.(); }
    clearSelection() {}
    write(data, done) { this.writes.push(data); done?.(); }
    reset() { this.resets += 1; }
    resize(cols, rows) { this.cols = cols; this.rows = rows; }
    focus() { this.textarea.focus(); }
    dispose() { this.disposed = true; this.element?.remove(); }
    refresh() {}
    clearTextureAtlas() {}
    getSelection() { return 'selected-text'; }
  }
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  win.Terminal = Terminal;
  win.WebSocket = Socket;
  win.FitAddon = { FitAddon: class { fit() {} } };
  win.ResizeObserver = class { constructor(fn) { this.callback = fn; } observe() {} disconnect() { this.disconnected = true; } };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };
  win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
  win.Auth = { wsTokenParam: () => 'token=secret' };
  win.Api = { nodeUrl: (server, path) => '/n/' + server + path };
  win.MobileUI = { isMobile: () => false };
  const host = win.document.getElementById('host');
  Object.defineProperties(host, { clientWidth: { configurable: true, value: 961 }, clientHeight: { configurable: true, value: 680 } });
  return { win, host, sockets, terminals, close: () => dom.window.close() };
}

afterEach(() => vi.useRealTimers());

function nativeFixture() {
  const f = fixture();
  const messages = [];
  f.win.__anymuxNativeTerminal = true;
  f.win.webkit = { messageHandlers: { anymuxNativeTerminal: { postMessage: (message) => messages.push(message) } } };
  return { ...f, messages };
}

describe('native Seam window stream', () => {
  it('uses native placeholders and only enables input after the matching snapshot and lease', async () => {
    const f = nativeFixture();
    const contexts = [];
    const session = new SeamWindowSession(f.win, { container: f.host, target, onContext: (ctx) => contexts.push(ctx) });
    try {
      await session.ready;
      expect(f.sockets).toHaveLength(0);
      const open = f.messages.find((message) => message.action === 'open');
      expect(open.url).toContain('/n/dev/ws/window-stream/%401');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ ...props, id: open.id, type });
      const socket = { onmessage: ({ data }) => event('message', { data }) };
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1, paneLeases: { '%2': { inputAllowed: false } } }) });
      sendLayout(socket);
      expect(f.host.querySelectorAll('.seam-native-terminal')).toHaveLength(2);
      expect(f.terminals).toHaveLength(0);
      expect(session.send('before snapshot', true, '%1')).toBe(false);
      event('frame', { paneId: '%1', kind: 'snapshot' });
      event('frame', { paneId: '%2', kind: 'snapshot' });
      expect(session.send('one', true, '%1')).toBe(true);
      expect(session.send('two', true, '%2')).toBe(false);
      expect(f.messages.filter((message) => message.action === 'send').map((message) => JSON.parse(message.data)))
        .toContainEqual({ type: 'input', paneId: '%1', data: 'one' });
      event('focus', { paneId: '%2' });
      expect(contexts.at(-1).paneId).toBe('%2');
      expect(f.host.querySelector('.seam-pane.is-active').dataset.paneId).toBe('%2');
      expect(f.messages.filter((message) => message.action === 'send').map((message) => JSON.parse(message.data)))
        .toContainEqual({ type: 'select-pane', paneId: '%2' });
      event('error', { reason: '终端窗口流协议无效' });
      expect(session.status).toBe('live');
      event('close', { code: 1002 });
      expect(session.status).toBe('invalid');
      expect(session.message).toBe('终端窗口流协议无效');
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('reports visible terminal rectangles, modal blocking, and hidden warm views', async () => {
    const f = nativeFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const { id } = f.messages.find((message) => message.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ ...props, id, type });
      event('open');
      const socket = { onmessage: ({ data }) => event('message', { data }) };
      sendLayout(socket);
      const setRect = (node, x, y, width, height) => {
        node.getBoundingClientRect = () => ({ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height });
      };
      setRect(f.host.querySelector('.seam-viewport'), 50, 30, 500, 300);
      const [left, right] = f.host.querySelectorAll('.seam-native-terminal');
      setRect(left, 55, 66, 230, 250);
      setRect(right, 295, 66, 270, 250);
      const geometry = () => f.messages.findLast((message) => message.action === 'geometry');
      const waitForGeometry = () => new Promise((resolve) => f.win.setTimeout(resolve, 35));
      await waitForGeometry();
      expect(geometry()).toMatchObject({ blocked: false, panes: [
        { paneId: '%1', x: 55, y: 66, width: 230, height: 250, visible: true },
        { paneId: '%2', x: 295, y: 66, width: 270, height: 250, visible: true, clip: { x: 295, y: 66, width: 255, height: 250 } },
      ] });

      const popup = f.win.document.createElement('div');
      popup.className = 'seam-context-menu';
      setRect(popup, 250, 100, 200, 100);
      f.win.document.body.append(popup);
      await waitForGeometry();
      expect(geometry()).toMatchObject({ blocked: true, obscured: false, panes: [
        { occlusions: [{ x: 250, y: 100, width: 35, height: 100 }] },
        { occlusions: [{ x: 295, y: 100, width: 155, height: 100 }] },
      ] });
      popup.remove();

      const modal = f.win.document.createElement('div');
      modal.setAttribute('aria-modal', 'true');
      setRect(modal, 100, 100, 300, 200);
      f.win.document.body.append(modal);
      await waitForGeometry();
      expect(geometry().blocked).toBe(true);
      modal.remove();
      await waitForGeometry();
      expect(geometry().blocked).toBe(false);

      session.setParked(true);
      await waitForGeometry();
      expect(geometry().panes.map(({ visible }) => visible)).toEqual([false, false]);
      session.setParked(false);
      await waitForGeometry();
      expect(geometry().panes.map(({ visible }) => visible)).toEqual([true, true]);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('preserves Swift pane identity through zoom and drops its bridge when switching to the mobile renderer', async () => {
    const f = nativeFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const { id } = f.messages.find((message) => message.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      const socket = { onmessage: ({ data }) => event('message', { data }) };
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout(socket);
      event('frame', { kind: 'snapshot', paneId: '%1' });
      event('frame', { kind: 'snapshot', paneId: '%2' });
      const left = f.host.querySelector('[data-pane-id="%1"] .seam-native-terminal');
      const right = f.host.querySelector('[data-pane-id="%2"] .seam-native-terminal');
      sendLayout(socket, { zoomed: true, activePaneId: '%2' });
      expect(left.isConnected).toBe(false);
      expect(right.isConnected).toBe(true);
      sendLayout(socket, { zoomed: false, activePaneId: '%2' });
      expect(left.isConnected).toBe(true);
      expect(f.messages.filter((message) => message.action === 'open')).toHaveLength(1);

      f.win.MobileUI.isMobile = () => true;
      f.win.dispatchEvent(new f.win.Event('resize'));
      expect(f.messages).toContainEqual({ action: 'close', id });
      expect(f.sockets).toHaveLength(1);
      expect(f.host.querySelector('.seam-native-terminal')).toBeNull();
      event('frame', { kind: 'snapshot', paneId: '%2' });
      expect(session.send('must wait for the replacement snapshot')).toBe(false);
      hydrateWindow(f.sockets[0], { activePaneId: '%2' });
      expect(session.send('from mobile')).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('loads deeper terminal history from native normal-screen scroll without requesting it from the alternate screen', async () => {
    const f = nativeFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const { id } = f.messages.find((message) => message.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout({ onmessage: ({ data }) => event('message', { data }) });
      const snapshot = { kind: 'snapshot', paneId: '%1', historyLines: 1000, historyTotal: 13_000 };
      event('frame', snapshot);
      const resyncs = () => f.messages.filter((message) => message.action === 'send')
        .map((message) => JSON.parse(message.data)).filter((message) => message.type === 'resync');
      event('scroll', { paneId: '%1', position: 0, alternate: true });
      event('scroll', { paneId: '%1', position: 0.8, alternate: false });
      expect(resyncs()).toEqual([]);
      event('scroll', { paneId: '%1', position: 0, alternate: false });
      expect(resyncs()).toEqual([{ type: 'resync', paneId: '%1', forceSnapshot: true, historyLines: 5000 }]);
      const pill = f.host.querySelector('.seam-pane[data-pane-id="%1"] .wb-history-pill');
      expect(pill.hidden).toBe(false);
      expect(pill.textContent).toContain('正在加载');
      event('frame', snapshot); // the server's byte budget leaves the depth unchanged
      expect(pill.textContent).toContain('还有 12000 行');
      event('scroll', { paneId: '%1', position: 0, alternate: true });
      expect(pill.hidden).toBe(true);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('switches renderers in the current document and waits for the replacement snapshot', async () => {
    const f = nativeFixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const id = f.messages.find((message) => message.action === 'open').id;
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout({ onmessage: ({ data }) => event('message', { data }) });
      event('frame', { kind: 'snapshot', paneId: '%1' });
      event('frame', { kind: 'snapshot', paneId: '%2' });
      f.win.__anymuxNativeTerminal = false;
      f.win.dispatchEvent(new f.win.Event('anymux-native-terminal-change'));
      expect(f.messages).toContainEqual({ id, action: 'close' });
      expect(f.sockets).toHaveLength(1);
      expect(session.send('stale')).toBe(false);
      hydrateWindow(f.sockets[0]);
      expect(session.send('fresh')).toBe(true);
      f.win.__anymuxNativeTerminal = true;
      f.win.dispatchEvent(new f.win.Event('anymux-native-terminal-change'));
      expect(f.messages.filter((message) => message.action === 'open')).toHaveLength(2);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('routes native pane interactions through the existing workbench actions with their source pane', async () => {
    const f = nativeFixture();
    const actions = [];
    const links = [];
    const uploads = [];
    const shortcuts = [];
    f.win.ContextMenu = { open: (menu) => actions.push(menu) };
    f.win.LinkDetect = { parseHyperlink: (text) => ({ kind: 'file', text }) };
    f.win.FilePreview = {
      activateHit: (...args) => links.push(args),
      hitTest: (line, column) => column === 5 ? { kind: 'file', text: line.trim() } : null,
    };
    f.win.TerminalUpload = { submit: (...args) => uploads.push(args) };
    f.win.document.addEventListener('keydown', (e) => shortcuts.push([e.key, e.code, e.metaKey, e.shiftKey]));
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const { id } = f.messages.find((message) => message.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout({ onmessage: ({ data }) => event('message', { data }) });
      const rect = { x: 0, y: 0, width: 300, height: 200 };
      for (const element of f.host.querySelectorAll('.seam-viewport, .seam-native-terminal')) element.getBoundingClientRect = () => rect;
      event('frame', { kind: 'snapshot', paneId: '%1' });
      event('frame', { kind: 'snapshot', paneId: '%2' });
      event('menu', { paneId: '%2', x: 120, y: 200, selection: 'selected' });
      expect(actions.at(-1)).toMatchObject({ x: 120, y: 200, items: expect.arrayContaining([expect.objectContaining({ id: 'copy', disabled: false })]) });
      expect(session.paste('report.png', '%2')).toBe(true);
      expect(f.messages.at(-1)).toMatchObject({ action: 'paste', paneId: '%2', text: 'report.png' });
      expect(session.openSearch('%2')).toBe(true);
      expect(f.messages.at(-1)).toMatchObject({ action: 'search', paneId: '%2' });
      event('link', { paneId: '%2', url: './report.md' });
      expect(links).toEqual([[{ kind: 'file', text: './report.md' }, '%2', { serverId: 'dev', paneId: '%2' }]]);
      event('link-at', { paneId: '%2', text: ' ./plain.txt ', column: 5 });
      expect(links.at(-1)).toEqual([{ kind: 'file', text: './plain.txt' }, '%2', { serverId: 'dev', paneId: '%2' }]);
      event('upload', { paneId: '%2', what: 'image', files: [{ name: 'report.png', mime: 'image/png', base64: 'cG5n' }] });
      expect(uploads).toEqual([[f.host, [expect.objectContaining({ name: 'report.png', type: 'image/png', size: 3 })], 'image', '%2']]);
      expect(session.activePaneId).toBe('%1');
      event('shortcut', { paneId: '%2', data: 'o', shift: true });
      expect(shortcuts).toEqual([['O', 'KeyO', true, true]]);
      session.setParked(true);
      event('upload', { paneId: '%2', files: [{ name: 'report.txt', mime: 'text/plain', base64: 'dGV4dA==' }] });
      expect(uploads.at(-1)).toEqual([f.host, [expect.objectContaining({ name: 'report.txt', type: 'text/plain', size: 4 })], 'file', '%2']);
    } finally {
      session.dispose();
      f.close();
    }
  });
});

describe('SeamWindowSession multi-pane workbench session', () => {
  it('decodes big-endian 0x01 output and 0x02 snapshot binary frames', () => {
    const out = decodeWindowBinaryFrame(encodeOutputBinary({ paneId: '%12', seq: 42, text: 'hello' }));
    expect(out.kind).toBe('output');
    expect(out.paneId).toBe('%12');
    expect(out.seq).toBe(42);
    expect(new TextDecoder().decode(out.data)).toBe('hello');

    const snap = decodeWindowBinaryFrame(encodeSnapshotBinary({
      paneId: '%7', seq: 3, cols: 110, rows: 32, historyTotal: 900, historyLines: 250, text: 'snap!',
    }));
    expect(snap).toMatchObject({ kind: 'snapshot', paneId: '%7', seq: 3, cols: 110, rows: 32, historyTotal: 900, historyLines: 250 });
    expect(new TextDecoder().decode(snap.data)).toBe('snap!');
    expect(() => decodeWindowBinaryFrame(new Uint8Array([0x09, 0]))).toThrow();
  });

  it('connects to /ws/window-stream, renders split layout, reuses xterms across layout updates, and ignores stale seq', async () => {
    const f = fixture();
    const contexts = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: { ...target },
      onContext: (ctx) => contexts.push(ctx),
    });
    await session.ready;
    const socket = f.sockets[0];
    expect(socket.url).toContain('/n/dev/ws/window-stream/%401');
    expect(socket.binaryType).toBe('arraybuffer');

    hydrateWindow(socket);
    expect(session.status).toBe('live');
    expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(2);
    expect(f.host.querySelectorAll('.seam-divider.is-v')).toHaveLength(1);
    expect(f.terminals).toHaveLength(2);

    // Output coalescing and duplicate-seq deduplication.
    socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: 'abc' }) });
    socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: 'dup' }) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(f.terminals[0].writes.map((b) => new TextDecoder().decode(b))).toEqual(['pane1', 'abc']);

    // Layout focus change reuses the exact same Terminal instances without reset!
    const resetsBefore = f.terminals[0].resets;
    sendLayout(socket, { activePaneId: '%2' });
    expect(f.terminals).toHaveLength(2);
    expect(f.terminals[0].resets).toBe(resetsBefore);
    expect(f.host.querySelector('.seam-pane[data-pane-id="%2"]').classList.contains('is-active')).toBe(true);
    expect(contexts.at(-1).paneId).toBe('%2');

    // Zoom renders active pane only without destroying other xterm state; unzoom brings both back.
    sendLayout(socket, { zoomed: true, activePaneId: '%2' });
    expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(1);
    expect(f.host.querySelector('.seam-pane').dataset.paneId).toBe('%2');
    sendLayout(socket, { zoomed: false, activePaneId: '%2' });
    expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(2);

    session.dispose();
    f.close();
  });

  it('shows follow-foreign lease banner with takeover & release controls while keeping input enabled', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket, { sizeLease: 'follow-foreign', foreignClient: true });

    expect(session.leaseBar.hidden).toBe(false);
    expect(session.leaseBar.textContent).toContain('接管尺寸');
    // Crucial: typing must stay allowed even while following another client's size!
    expect(session.send('ls\r')).toBe(true);
    expect(socket.sent.at(-1)).toEqual({ type: 'input', paneId: '%1', data: 'ls\r' });

    f.host.querySelector('.seam-lease-btn').click();
    expect(socket.sent.at(-1)).toEqual({ type: 'takeover' });

    socket.onmessage({ data: JSON.stringify({ type: 'size-lease', protocol: 1, sizeLease: 'owner', foreignClient: true, windowCols: 120, windowRows: 36 }) });
    expect(f.host.querySelector('.seam-lease-btn').textContent).toBe('恢复跟随');
    f.host.querySelector('.seam-lease-btn').click();
    expect(socket.sent.at(-1)).toEqual({ type: 'release-takeover' });

    session.dispose();
    f.close();
  });

  it('supports inline close confirmation, inline rename, divider drag resize, and Shift+Right-Click passthrough', async () => {
    const f = fixture();
    const actions = [];
    const openMenu = vi.fn();
    f.win.ContextMenu = { open: openMenu, installLongPress: () => () => {} };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Inline close confirm (never window.confirm)
    const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    pane1.querySelector('[data-pane-action="close"]').click();
    expect(pane1.classList.contains('is-confirming')).toBe(true);
    pane1.querySelector('.pane-confirm .is-danger').click();
    expect(actions).toContainEqual({ action: 'close-pane', detail: { paneId: '%1' } });

    // Inline double-click rename
    pane1.querySelector('.pane-title').dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    const renameInput = pane1.querySelector('.pane-rename-input');
    renameInput.value = 'API Worker';
    renameInput.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(actions).toContainEqual({ action: 'rename-pane', detail: { paneId: '%1', label: 'API Worker' } });

    // Divider drag resize & double-click equalize
    const divider = f.host.querySelector('.seam-divider');
    divider.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    expect(actions).toContainEqual({ action: 'equalize', detail: { layout: 'even-horizontal' } });

    divider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 400, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 480, bubbles: true }));
    expect(socket.sent.some((msg) => msg.type === 'resize-pane-size' && msg.paneId === '%1' && msg.cols === 70)).toBe(true);

    // Zone 2 Shift+Right-Click passthrough: ContextMenu must NOT open and default must NOT be prevented
    const body = pane1.querySelector('.pane-body');
    const shiftEvt = new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true, clientX: 100, clientY: 100 });
    body.dispatchEvent(shiftEvt);
    expect(shiftEvt.defaultPrevented).toBe(false);
    expect(openMenu).not.toHaveBeenCalled();

    // Plain Right-Click opens ContextMenu and prevents default
    const normalEvt = new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: false, clientX: 100, clientY: 100 });
    body.dispatchEvent(normalEvt);
    expect(normalEvt.defaultPrevented).toBe(true);
    expect(openMenu).toHaveBeenCalledOnce();

    session.dispose();
    f.close();
  });

  it('reports a rejected local input without resending it over the WebSocket', async () => {
    const f = fixture({ url: 'http://127.0.0.1:7681' });
    const postMessage = vi.fn();
    f.win.webkit = { messageHandlers: { anymuxLocalTerminal: { postMessage } } };
    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target, serverId: 'local' } });
    try {
      await session.ready;
      const ws = f.sockets[0];
      ws.onmessage({ data: JSON.stringify({ type: 'local-ipc', path: 'fixture', token: 'fixture' }) });
      const [{ id }] = postMessage.mock.calls[0];
      f.win.__anymuxLocalTerminalEvent({ id, type: 'text', data: '{"type":"ready","protocol":1}' });
      postMessage.mockImplementationOnce(() => { throw new Error('bridge unavailable'); });
      expect(session._sendInputImmediate('%1', 'x')).toBe(false);
      expect(ws.sent.filter(m => m.type === 'input')).toEqual([]);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('recovers over WebSocket when local IPC opens but the first snapshot never arrives', async () => {
    vi.useFakeTimers();
    const f = fixture({ url: 'http://127.0.0.1:7681' });
    const postMessage = vi.fn();
    f.win.webkit = { messageHandlers: { anymuxLocalTerminal: { postMessage } } };
    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target, serverId: 'local' } });
    try {
      await session.ready;
      const ws = f.sockets[0];
      expect(ws.url).toContain('&localIpc=1');
      ws.onmessage({ data: JSON.stringify({ type: 'local-ipc', path: 'fixture', token: 'fixture' }) });
      const [{ id }] = postMessage.mock.calls[0];
      f.win.__anymuxLocalTerminalEvent({ id, type: 'text', data: '{"type":"ready","protocol":1}' });
      expect(session.send('x')).toBe(false);
      await vi.advanceTimersByTimeAsync(21_001);
      expect(f.sockets).toHaveLength(2);
      expect(f.sockets[1].url).not.toContain('localIpc');
      hydrateWindow(f.sockets[1]);
      expect(session.status).toBe('live');
      expect(f.sockets[1].sent.filter(m => m.type === 'input')).toEqual([]);
      expect(session.send('y')).toBe(true);
      expect(f.sockets[1].sent.at(-1)).toMatchObject({ type: 'input', data: 'y' });
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('pauses cleanly on detach and only reconnects when refresh() is called', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);
    socket.onmessage({ data: JSON.stringify({ type: 'exit', reason: 'detached' }) });
    expect(session.status).toBe('detached');
    expect(session.send('blocked')).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets).toHaveLength(1);
    session.refresh();
    expect(f.sockets).toHaveLength(2);
    session.dispose();
    f.close();
  });

  it('keeps tmux window titles out of shell prompts across output frames and panes', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    const term = new xterm.Terminal({ allowProposedApi: true });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      const titles = [];
      term.onTitleChange((title) => titles.push(title));
      const output = (paneId, seq, text) => socket.onmessage({ data: encodeOutputBinary({ paneId, seq, text }) });
      const command = 'dataant connect-device';
      output('%1', 1, command + '\r\n\x1b]2;' + command + '\x1b\\\x1b');
      await Promise.resolve();
      output('%2', 1, 'keep');
      output('%1', 2, 'kdata');
      await Promise.resolve();
      output('%1', 3, 'ant\x1b');
      output('%1', 4, '\\是否连接屏幕 [True]: \r\n\x1bk目录\x1b\\dataant');
      await Promise.resolve();
      for (const bytes of f.terminals[0].writes.slice(1)) {
        await new Promise((resolve) => term.write(bytes, resolve));
      }
      expect(term.buffer.active.getLine(0).translateToString(true)).toBe(command);
      expect(term.buffer.active.getLine(1).translateToString(true)).toBe('是否连接屏幕 [True]: ');
      expect(term.buffer.active.getLine(2).translateToString(true)).toBe('dataant');
      expect(titles).toEqual([command]);
      expect(new TextDecoder().decode(f.terminals[1].writes.at(-1))).toBe('keep');

      output('%1', 5, '\x1bkpartial');
      await Promise.resolve();
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 6, cols: 60, rows: 36, text: 'resync' }) });
      output('%1', 7, 'kept after snapshot');
      await Promise.resolve();
      expect(new TextDecoder().decode(f.terminals[0].writes.at(-1))).toBe('kept after snapshot');
    } finally {
      term.dispose();
      session.dispose();
      f.close();
    }
  });

  it('never freezes output or input after resize resync snapshots with monotonic or reset seq', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    for (let s = 1; s <= 10; s++) {
      socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: s, text: `o${s}` }) });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Case A: Monotonic server resync snapshot (seq = 11) + subsequent live output (seq = 12)
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 11, cols: 72, rows: 36, text: 'resync-a' }) });
    socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 12, text: 'live-after-a' }) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(f.terminals[0].writes.slice(-2).map((b) => new TextDecoder().decode(b))).toEqual(['resync-a', 'live-after-a']);
    expect(session.send('pwd\r')).toBe(true);

    // Case B: Older server snapshot reset (seq = 0) + restarted live output (seq = 1)
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 80, rows: 36, text: 'resync-b' }) });
    socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: 'live-after-b' }) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(f.terminals[0].writes.slice(-2).map((b) => new TextDecoder().decode(b))).toEqual(['resync-b', 'live-after-b']);
    expect(session.send('ls\r')).toBe(true);

    session.dispose();
    f.close();
  });

  it('previews divider drag smoothly without mid-drag commands, preserves DOM in place, and computes nested split leaf widths', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const pane1El = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    const divider = f.host.querySelector('.seam-divider');
    const [leftBranch, rightBranch] = f.host.querySelectorAll('.seam-branch');

    // pointerdown -> pointermove previews flex without sending resize-pane-size mid-drag
    divider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 400, bubbles: true }));
    expect(session.stage.classList.contains('is-dragging-divider')).toBe(true);
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 480, bubbles: true }));
    expect(leftBranch.style.flex).toBe('70 1 16px');
    expect(rightBranch.style.flex).toBe('49 1 16px');
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toHaveLength(0);

    // pointerup commits exactly one resize-pane-size and clears drag state
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 480, bubbles: true }));
    expect(session.stage.classList.contains('is-dragging-divider')).toBe(false);
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toEqual([
      { type: 'resize-pane-size', paneId: '%1', cols: 70 },
    ]);

    // Updated layout message with same topology updates flex weights in place without detaching panes
    sendLayout(socket, {
      panes: [
        { id: '%1', index: 0, active: true, width: 70, height: 36, cwd: '/srv/app-one', command: 'claude' },
        { id: '%2', index: 1, active: false, width: 49, height: 36, cwd: '/srv/app-two', command: 'bash' },
      ],
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 70, height: 36 },
          { type: 'pane', paneId: '%2', width: 49, height: 36 },
        ],
      },
    });
    expect(f.host.querySelector('.seam-pane[data-pane-id="%1"]')).toBe(pane1El);
    expect(leftBranch.style.flex).toBe('70 1 16px');
    expect(rightBranch.style.flex).toBe('49 1 16px');

    // Nested split on the left side: composite left branch width=80, rightmost leaf %2 width=40.
    sendLayout(socket, {
      panes: [
        { id: '%1', index: 0, active: true, width: 39, height: 36, command: 'bash' },
        { id: '%2', index: 1, active: false, width: 40, height: 36, command: 'claude' },
        { id: '%3', index: 2, active: false, width: 39, height: 36, command: 'zsh' },
      ],
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: [
          {
            type: 'split',
            dir: 'row',
            width: 80,
            height: 36,
            children: [
              { type: 'pane', paneId: '%1', width: 39, height: 36 },
              { type: 'pane', paneId: '%2', width: 40, height: 36 },
            ],
          },
          { type: 'pane', paneId: '%3', width: 39, height: 36 },
        ],
      },
    });
    socket.sent.length = 0;
    const outerDivider = f.host.querySelector('.seam-divider[data-left-pane="%2"][data-right-pane="%3"]');
    expect(outerDivider).not.toBeNull();
    outerDivider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, bubbles: true }));
    // Legacy fallback without resizeSplits targets direct right leaf %3 with inverted delta (39 - 10 = 29),
    // because resizing %2 would hit inner row(%1,%2) instead of the outer divider.
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toEqual([
      { type: 'resize-pane-size', paneId: '%3', cols: 29 },
    ]);

    // When server advertises resizeSplits: true, dragging outerDivider sends exact split-tree adjustment
    socket.sent.length = 0;
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, resizeSplits: true,
    }) });
    outerDivider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toEqual([
      {
        type: 'resize-splits',
        layoutSig: 'row(row(pane(%1),pane(%2)),pane(%3))',
        adjustments: [{ path: [], index: 0, dir: 'row', delta: 10 }],
      },
    ]);

    session.dispose();
    f.close();
  });

  it('accounts for pane padding, tmux dividers, and pane-border-status rows in _measureWindowGrid and branch flex', async () => {
    const f = fixture();
    const dims = { w: 227 * 8 + 50, h: 86 * 18 + 81 }; // 227 cols * 8px + 50px chrome; 86 rows * 18px + 81px chrome
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    Object.defineProperties(session.treeHost, {
      clientWidth: { configurable: true, get: () => dims.w },
      clientHeight: { configurable: true, get: () => dims.h },
    });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready',
      protocol: 1,
      instanceId: '42:123',
      sessionId: '$1',
      windowId: '@1',
      windowCols: 229,
      windowRows: 88,
      zoomed: false,
      sizeLease: 'owner',
      inputAllowed: true,
      foreignClient: false,
    }) });

    const panes = [
      { id: '%14', index: 0, active: false, width: 100, height: 87, command: 'fish' },
      { id: '%15', index: 1, active: true, width: 128, height: 46, command: 'lazygit' },
      { id: '%16', index: 2, active: false, width: 55, height: 40, command: 'fish' },
      { id: '%17', index: 3, active: false, width: 72, height: 40, command: 'fish' },
    ];
    const tree = {
      type: 'split',
      dir: 'row',
      width: 229,
      height: 88,
      children: [
        { type: 'pane', paneId: '%14', width: 100, height: 88 },
        {
          type: 'split',
          dir: 'col',
          width: 128,
          height: 88,
          children: [
            { type: 'pane', paneId: '%15', width: 128, height: 47 },
            {
              type: 'split',
              dir: 'row',
              width: 128,
              height: 40,
              children: [
                { type: 'pane', paneId: '%16', width: 55, height: 40 },
                { type: 'pane', paneId: '%17', width: 72, height: 40 },
              ],
            },
          ],
        },
      ],
    };
    sendLayout(socket, { windowCols: 229, windowRows: 88, activePaneId: '%15', panes, tree });
    for (const p of panes) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: p.id, seq: 0, cols: p.width, rows: p.height, text: p.id }) });
    }

    // Branch flex uses content rows + fixed chrome basis (40 vs 40)
    const rightColBranches = f.host.querySelectorAll('.seam-split.is-col > .seam-branch');
    expect(rightColBranches).toHaveLength(2);
    expect(rightColBranches[0].style.flex).toBe('46 1 40px');
    expect(rightColBranches[1].style.flex).toBe('40 1 40px');

    // Exact 1:1 grid measurement: 229x88 converges with zero extra clipped cols or blank bottom rows
    expect(session._measureWindowGrid()).toEqual({ cols: 229, rows: 88 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Zoomed pane with pane-border-status top (87 content rows inside 88 window rows) also compensates cleanly
    dims.w = 229 * 8 + 16;
    dims.h = 87 * 18 + 40;
    sendLayout(socket, {
      windowCols: 229,
      windowRows: 88,
      zoomed: true,
      activePaneId: '%15',
      panes: panes.map((p) => (p.id === '%15' ? { ...p, width: 229, height: 87 } : p)),
      tree,
    });
    expect(session._measureWindowGrid()).toEqual({ cols: 229, rows: 88 });

    session.dispose();
    f.close();
  });

  it('supports 3-way T-junction 2D dragging without firing parent divider 1D drag', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const panes = [
      { id: '%14', index: 0, active: false, width: 100, height: 87, command: 'fish' },
      { id: '%15', index: 1, active: true, width: 128, height: 46, command: 'lazygit' },
      { id: '%16', index: 2, active: false, width: 55, height: 40, command: 'fish' },
      { id: '%17', index: 3, active: false, width: 72, height: 40, command: 'fish' },
    ];
    const tree = {
      type: 'split', dir: 'row', width: 229, height: 88, x: 0, y: 0,
      children: [
        { type: 'pane', paneId: '%14', width: 100, height: 88, x: 0, y: 0 },
        {
          type: 'split', dir: 'col', width: 128, height: 88, x: 101, y: 0,
          children: [
            { type: 'pane', paneId: '%15', width: 128, height: 47, x: 101, y: 0 },
            {
              type: 'split', dir: 'row', width: 128, height: 40, x: 101, y: 48,
              children: [
                { type: 'pane', paneId: '%16', width: 55, height: 40, x: 101, y: 48 },
                { type: 'pane', paneId: '%17', width: 72, height: 40, x: 157, y: 48 },
              ],
            },
          ],
        },
      ],
    };
    sendLayout(socket, { windowCols: 229, windowRows: 88, activePaneId: '%15', panes, tree });

    const junctions = [...f.host.querySelectorAll('.seam-junction')];
    expect(junctions).toHaveLength(2);
    expect(junctions.every((el) => el.dataset.junctionKind === 't')).toBe(true);

    // Outer T-junction at (x=100, y=47) between %14 (left) and %15 / [%16,%17] (right)
    const outerT = junctions.find((el) => el.dataset.junctionX === '100' && el.dataset.junctionY === '47');
    expect(outerT).toBeTruthy();

    // Hovering lights up BOTH intersecting dividers
    outerT.dispatchEvent(new f.win.MouseEvent('pointerenter', { bubbles: false }));
    expect(f.host.querySelectorAll('.seam-divider.is-junction-hover')).toHaveLength(2);

    // Drag +10 cols (+80px) and -4 rows (-72px) simultaneously
    socket.sent.length = 0;
    outerT.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, clientY: 500, bubbles: true }));
    expect(session.stage.classList.contains('is-dragging-xy')).toBe(true);
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 580, clientY: 428, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size' || m.type === 'resize-pane-batch')).toHaveLength(0);

    const outerRowBranches = f.host.querySelectorAll('.seam-tree-host > .seam-split.is-row > .seam-branch');
    const rightColBranches = f.host.querySelectorAll('.seam-split.is-col > .seam-branch');
    expect(outerRowBranches[0].style.flex).toBe('110 1 16px');
    expect(outerRowBranches[1].style.flex).toBe('117 1 33px');
    expect(rightColBranches[0].style.flex).toBe('42 1 40px');
    expect(rightColBranches[1].style.flex).toBe('44 1 40px');

    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, clientY: 428, bubbles: true }));
    expect(session.stage.classList.contains('is-dragging-xy')).toBe(false);
    // Exactly ONE atomic batch resize; parent 1D divider resize must NOT fire
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toHaveLength(0);
    expect(socket.sent.filter((m) => m.type === 'resize-pane-batch')).toEqual([
      {
        type: 'resize-pane-batch',
        resizes: [
          { paneId: '%14', cols: 110 },
          { paneId: '%15', rows: 42 },
        ],
      },
    ]);

    session.dispose();
    f.close();
  });

  it('supports 4-way +-junction 2D dragging for both col[row,row] and row[col,col] 2x2 grids', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Case 1: col[row(%1,%2), row(%3,%4)]
    const panes = [
      { id: '%1', index: 0, active: true, width: 60, height: 18, command: 'fish' },
      { id: '%2', index: 1, active: false, width: 59, height: 18, command: 'fish' },
      { id: '%3', index: 2, active: false, width: 60, height: 17, command: 'fish' },
      { id: '%4', index: 3, active: false, width: 59, height: 17, command: 'fish' },
    ];
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      activePaneId: '%1',
      panes,
      tree: {
        type: 'split', dir: 'col', width: 120, height: 36, x: 0, y: 0,
        children: [
          {
            type: 'split', dir: 'row', width: 120, height: 18, x: 0, y: 0,
            children: [
              { type: 'pane', paneId: '%1', width: 60, height: 18, x: 0, y: 0 },
              { type: 'pane', paneId: '%2', width: 59, height: 18, x: 61, y: 0 },
            ],
          },
          {
            type: 'split', dir: 'row', width: 120, height: 17, x: 0, y: 19,
            children: [
              { type: 'pane', paneId: '%3', width: 60, height: 17, x: 0, y: 19 },
              { type: 'pane', paneId: '%4', width: 59, height: 17, x: 61, y: 19 },
            ],
          },
        ],
      },
    });

    const cross1 = f.host.querySelectorAll('.seam-junction');
    expect(cross1).toHaveLength(1);
    expect(cross1[0].dataset.junctionKind).toBe('cross');

    socket.sent.length = 0;
    cross1[0].dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 440, clientY: 336, bubbles: true })); // +5 cols, +2 rows
    const rowSplits1 = f.host.querySelectorAll('.seam-split.is-row');
    expect(rowSplits1[0].children[0].style.flex).toBe('65 1 16px');
    expect(rowSplits1[1].children[0].style.flex).toBe('65 1 16px');
    const colBranches1 = f.host.querySelectorAll('.seam-tree-host > .seam-split.is-col > .seam-branch');
    expect(colBranches1[0].style.flex).toBe('20 1 40px');
    expect(colBranches1[1].style.flex).toBe('15 1 40px');

    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 440, clientY: 336, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-pane-batch')).toEqual([
      {
        type: 'resize-pane-batch',
        resizes: [
          { paneId: '%1', cols: 65 },
          { paneId: '%3', cols: 65 },
          { paneId: '%2', rows: 20 },
        ],
      },
    ]);

    // Case 2: row[col(%1,%3), col(%2,%4)]
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      activePaneId: '%1',
      panes,
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36, x: 0, y: 0,
        children: [
          {
            type: 'split', dir: 'col', width: 60, height: 36, x: 0, y: 0,
            children: [
              { type: 'pane', paneId: '%1', width: 60, height: 18, x: 0, y: 0 },
              { type: 'pane', paneId: '%3', width: 60, height: 17, x: 0, y: 19 },
            ],
          },
          {
            type: 'split', dir: 'col', width: 59, height: 36, x: 61, y: 0,
            children: [
              { type: 'pane', paneId: '%2', width: 59, height: 18, x: 61, y: 0 },
              { type: 'pane', paneId: '%4', width: 59, height: 17, x: 61, y: 19 },
            ],
          },
        ],
      },
    });

    const cross2 = f.host.querySelectorAll('.seam-junction');
    expect(cross2).toHaveLength(1);
    expect(cross2[0].dataset.junctionKind).toBe('cross');

    socket.sent.length = 0;
    cross2[0].dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 400, clientY: 300, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 360, clientY: 264, bubbles: true })); // -5 cols, -2 rows
    expect(socket.sent.filter((m) => m.type === 'resize-pane-batch')).toEqual([
      {
        type: 'resize-pane-batch',
        resizes: [
          { paneId: '%3', cols: 55 },
          { paneId: '%1', rows: 16 },
          { paneId: '%2', rows: 16 },
        ],
      },
    ]);

    session.dispose();
    f.close();
  });

  it('keeps seam-junction above all dividers without a stacking context trap and reveals seam-hover preview cleanly', async () => {
    const css = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const dividerRule = css.match(/\.seam-divider\s*\{([^}]*)\}/)?.[1] || '';
    expect(dividerRule).not.toMatch(/z-index\s*:/);
    const dividerBeforeRule = css.match(/\.seam-divider::before\s*\{([^}]*)\}/)?.[1] || '';
    const dividerAfterRule = css.match(/\.seam-divider::after\s*\{([^}]*)\}/)?.[1] || '';
    expect(dividerBeforeRule).toMatch(/z-index:\s*6;/);
    expect(dividerAfterRule).toMatch(/z-index:\s*7;/);
    const junctionRule = css.match(/\.seam-junction\s*\{([^}]*)\}/)?.[1] || '';
    expect(junctionRule).toMatch(/z-index:\s*12;/);
    expect(junctionRule).toMatch(/width:\s*24px;/);
    expect(junctionRule).toMatch(/height:\s*24px;/);
    expect(junctionRule).toMatch(/border-radius:\s*50%;/);
    expect(css).toContain('.seam-junction.is-seam-hover::after');

    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const panes = [
      { id: '%1', index: 0, active: true, width: 60, height: 18, command: 'fish' },
      { id: '%2', index: 1, active: false, width: 59, height: 18, command: 'fish' },
      { id: '%3', index: 2, active: false, width: 60, height: 17, command: 'fish' },
      { id: '%4', index: 3, active: false, width: 59, height: 17, command: 'fish' },
    ];
    const buildTree = () => ({
      type: 'split', dir: 'row', width: 120, height: 36, x: 0, y: 0,
      children: [
        {
          type: 'split', dir: 'col', width: 60, height: 36, x: 0, y: 0,
          children: [
            { type: 'pane', paneId: '%1', width: 60, height: 18, x: 0, y: 0 },
            { type: 'pane', paneId: '%3', width: 60, height: 17, x: 0, y: 19 },
          ],
        },
        {
          type: 'split', dir: 'col', width: 59, height: 36, x: 61, y: 0,
          children: [
            { type: 'pane', paneId: '%2', width: 59, height: 18, x: 61, y: 0 },
            { type: 'pane', paneId: '%4', width: 59, height: 17, x: 61, y: 19 },
          ],
        },
      ],
    });
    sendLayout(socket, { windowCols: 120, windowRows: 36, activePaneId: '%1', panes, tree: buildTree() });

    const firstHandle = f.host.querySelector('.seam-junction');
    expect(firstHandle).toBeTruthy();
    const outerV = f.host.querySelector('.seam-tree-host > .seam-split.is-row > .seam-divider');
    const rightH = f.host.querySelectorAll('.seam-split.is-col > .seam-divider')[1];
    expect(outerV).toBeTruthy();
    expect(rightH).toBeTruthy();

    outerV.dispatchEvent(new f.win.MouseEvent('pointerenter', { bubbles: false }));
    expect(firstHandle.classList.contains('is-seam-hover')).toBe(true);
    rightH.dispatchEvent(new f.win.MouseEvent('pointerenter', { bubbles: false }));
    outerV.dispatchEvent(new f.win.MouseEvent('pointerleave', { bubbles: false }));
    expect(firstHandle.classList.contains('is-seam-hover')).toBe(true);
    rightH.dispatchEvent(new f.win.MouseEvent('pointerleave', { bubbles: false }));
    expect(firstHandle.classList.contains('is-seam-hover')).toBe(false);

    // Re-sync layout: old handle must be detached & cleaned up without stale listeners
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      activePaneId: '%2',
      panes: panes.map((p) => ({ ...p, active: p.id === '%2' })),
      tree: buildTree(),
    });
    const nextHandle = f.host.querySelector('.seam-junction');
    expect(nextHandle).toBeTruthy();
    expect(nextHandle).not.toBe(firstHandle);

    outerV.dispatchEvent(new f.win.MouseEvent('pointerenter', { bubbles: false }));
    expect(firstHandle.classList.contains('is-seam-hover')).toBe(false);
    expect(nextHandle.classList.contains('is-seam-hover')).toBe(true);
    outerV.dispatchEvent(new f.win.MouseEvent('pointerleave', { bubbles: false }));

    session.dispose();
    expect(session._junctionCleanups).toHaveLength(0);
    f.close();
  });

  it('marks the session exited with window_closed instead of detached when window-exit arrives', async () => {
    const f = fixture();
    const states = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onState: (state) => states.push(state),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    socket.onmessage({ data: JSON.stringify({ type: 'window-exit', windowId: '@1', reason: 'window_closed' }) });
    expect(session.status).toBe('exited');
    expect(session.reason).toBe('window_closed');
    expect(states.at(-1)).toMatchObject({
      status: 'exited',
      reason: 'window_closed',
      message: '窗口已关闭',
    });

    session.dispose();
    f.close();
  });

  it('exposes 更多历史, 重置窗格, and 4-mode 打开 Git 预览 submenu in rail and body context menus plus requestResync', async () => {
    const f = fixture();
    const actions = [];
    const menus = [];
    f.win.ContextMenu = { open: (spec) => menus.push(spec), installLongPress: () => () => {} };
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const rail = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
    rail.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const railMenu = menus.at(-1);
    expect(railMenu.items.find((i) => i.id === 'history')?.label).toBe('更多历史');
    expect(railMenu.items.find((i) => i.id === 'respawn')).toMatchObject({ label: '重置窗格', danger: true });
    const railGit = railMenu.items.find((i) => i.id === 'open-git-preview');
    expect(railGit.children.map((c) => c.label)).toEqual(['侧边栏', '覆盖当前窗格', '向下分窗展示', '向右分窗展示']);
    railGit.children[2].action();
    railMenu.items.find((i) => i.id === 'respawn').action();
    expect(actions).toEqual([
      { action: 'open-git-preview', detail: { paneId: '%1', mode: 'split-down' } },
      { action: 'respawn-pane', detail: { paneId: '%1' } },
    ]);

    const body = f.host.querySelector('.seam-pane[data-pane-id="%1"] .pane-body');
    body.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
    const bodyMenu = menus.at(-1);
    expect(bodyMenu.items.find((i) => i.id === 'history')?.label).toBe('更多历史');
    expect(bodyMenu.items.find((i) => i.id === 'respawn')).toMatchObject({ label: '重置窗格', danger: true });
    expect(bodyMenu.items.find((i) => i.id === 'close')).toMatchObject({ label: '关闭窗格', danger: true });
    expect(bodyMenu.items.find((i) => i.id === 'open-git-preview')?.children?.map((c) => c.id)).toEqual([
      'git-preview-sidebar',
      'git-preview-replace',
      'git-preview-down',
      'git-preview-right',
    ]);

    actions.length = 0;
    bodyMenu.items.find((i) => i.id === 'close').action();
    expect(actions).toEqual([{ action: 'close-pane', detail: { paneId: '%1' } }]);

    const body2 = f.host.querySelector('.seam-pane[data-pane-id="%2"] .pane-body');
    body2.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }));
    actions.length = 0;
    menus.at(-1).items.find((i) => i.id === 'close').action();
    expect(actions).toEqual([{ action: 'close-pane', detail: { paneId: '%2' } }]);

    sendLayout(socket, {
      activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 120, height: 36, cwd: '/srv/app-one', command: 'claude' }],
      tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
    });
    const singleBody = f.host.querySelector('.seam-pane[data-pane-id="%1"] .pane-body');
    singleBody.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
    actions.length = 0;
    menus.at(-1).items.find((i) => i.id === 'close').action();
    expect(actions).toEqual([{ action: 'close-window', detail: { paneId: '%1' } }]);

    socket.sent.length = 0;
    expect(session.requestResync('%1', true)).toBe(true);
    expect(socket.sent).toEqual([{ type: 'resync', paneId: '%1', forceSnapshot: true }]);

    session.dispose();
    f.close();
  });

  it('defaults mobile multi-pane windows to single-pane focus switcher with split toggle, rail menu button, touch scroll, and scroll-to-bottom pill', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const menus = [];
    f.win.ContextMenu = { open: (spec) => menus.push(spec), installLongPress: () => () => {} };

    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Multi-pane on mobile shows 1 focused pane + mobile pane switcher tabs
    expect(session.mobilePaneBar.hidden).toBe(false);
    expect(f.host.querySelectorAll('.seam-mobile-pane-tab')).toHaveLength(2);
    expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(1);
    expect(f.host.querySelector('.seam-pane').dataset.paneId).toBe('%1');

    // Mobile always uses single-pane switcher (no split mode toggle)
    expect(f.host.querySelector('.seam-mobile-split-toggle')).toBeNull();

    // Switch active pane via mobile tab bar
    f.host.querySelectorAll('.seam-mobile-pane-tab')[1].click();
    expect(session.activePaneId).toBe('%2');
    expect(f.host.querySelectorAll('.seam-pane')).toHaveLength(1);
    expect(f.host.querySelector('.seam-pane').dataset.paneId).toBe('%2');

    // Clicking visible rail menu button opens pane-rail ContextMenu items anchored to button
    const menuBtn = f.host.querySelector('[data-pane-action="menu"]');
    menuBtn.click();
    expect(menus.at(-1).anchor).toBe(menuBtn);
    expect(menus.at(-1).items.some((i) => i.id === 'open-git-preview')).toBe(true);
    expect(menus.at(-1).items.some((i) => i.id === 'respawn')).toBe(true);

    // Touch swipe scrolls normal scrollback via term.scrollLines and toggles ↓ 底部 pill
    const term2 = f.terminals[1];
    const body2 = f.host.querySelector('.seam-pane[data-pane-id="%2"] .pane-body');
    const dispatchTouch = (type, x, y) => {
      const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] });
      body2.dispatchEvent(ev);
    };
    dispatchTouch('touchstart', 100, 300);
    dispatchTouch('touchmove', 100, 240); // swipe up -> +60px -> scrollLines(+3)
    dispatchTouch('touchend', 100, 240);
    expect(term2.scrolledLines.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3);

    // Scrolled up normal buffer exposes ↓ 底部 pill which returns to bottom on click
    term2.buffer.active.baseY = 50;
    term2.buffer.active.viewportY = 20;
    term2.listeners.scroll?.();
    const bottomBtn = f.host.querySelector('.seam-pane[data-pane-id="%2"] .wb-scroll-bottom');
    expect(bottomBtn.hidden).toBe(false);
    bottomBtn.click();
    expect(term2.scrolledToBottom).toBe(1);
    expect(bottomBtn.hidden).toBe(true);

    // Mouse-tracking TUI apps receive SGR wheel sequences on touch swipe
    socket.sent.length = 0;
    term2.modes.mouseTrackingMode = 'sgr';
    dispatchTouch('touchstart', 100, 200);
    dispatchTouch('touchmove', 100, 254); // swipe down -> wheel up \x1b[<64;...M
    dispatchTouch('touchend', 100, 254);
    expect(socket.sent.some((m) => m.type === 'input' && m.paneId === '%2' && m.data.includes('\x1b[<64;'))).toBe(true);

    session.dispose();
    f.close();
  });

  it('cancels stale resize timers across ready-before-layout updates and prevents mobile single-pane resize loops', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const dims = { w: 390, h: 621 };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    Object.defineProperties(session.treeHost, {
      clientWidth: { configurable: true, get: () => dims.w },
      clientHeight: { configurable: true, get: () => dims.h },
    });
    await session.ready;

    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    // Initial uneven 2-pane horizontal split (202x90, pane-border-status top => layout height 90, content 89)
    const initialPanes = [
      { id: '%1', index: 0, active: false, width: 96, height: 89, command: 'fish' },
      { id: '%2', index: 1, active: true, width: 105, height: 89, command: 'bash' },
    ];
    const initialTree = {
      type: 'split', dir: 'row', width: 202, height: 90,
      children: [
        { type: 'pane', paneId: '%1', width: 96, height: 90 },
        { type: 'pane', paneId: '%2', width: 105, height: 90 },
      ],
    };
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 202, windowRows: 90, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(socket, { windowCols: 202, windowRows: 90, activePaneId: '%2', panes: initialPanes, tree: initialTree });
    for (const t of f.terminals) {
      t._core._renderService.dimensions.css.cell = { width: 7.66, height: 17 };
    }
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 96, rows: 89, text: 'p1' }) });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 105, rows: 89, text: 'p2' }) });

    // Wait 80ms -> computes fixed-overhead mobile target (targetCols=48, share=105/201 -> 93x36 with 0px mobile rail)
    socket.sent.length = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toEqual([
      { type: 'resize-window', cols: 93, rows: 36 },
    ]);

    // Case A: ready(88x36) arrives BEFORE layout(88x36, %2=48x35).
    // Even if delayed >80ms or immediately followed by layout, no bogus resize against stale %2=105x89 is scheduled/fired.
    socket.sent.length = 0;
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 88, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Matching layout confirms %2 is already exact (48x35) -> zero further resizes
    sendLayout(socket, {
      windowCols: 88, windowRows: 36, activePaneId: '%2',
      panes: [
        { id: '%1', index: 0, active: false, width: 39, height: 35, command: 'fish' },
        { id: '%2', index: 1, active: true, width: 48, height: 35, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 88, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 39, height: 36 },
          { type: 'pane', paneId: '%2', width: 48, height: 36 },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Case B: If a resize timer IS armed and a subsequent fit() converges (cols === windowCols && rows === windowRows), cancel timer
    sendLayout(socket, {
      windowCols: 92, windowRows: 36, activePaneId: '%2',
      panes: [
        { id: '%1', index: 0, active: false, width: 41, height: 35, command: 'fish' },
        { id: '%2', index: 1, active: true, width: 50, height: 35, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 92, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 41, height: 36 },
          { type: 'pane', paneId: '%2', width: 50, height: 36 },
        ],
      },
    });
    expect(session.resizeTimer).not.toBeNull();
    // Before 80ms elapses, tmux settles at 88x36 (%2=48x35) -> must cancel the pending resizeTimer
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 88, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(socket, {
      windowCols: 88, windowRows: 36, activePaneId: '%2',
      panes: [
        { id: '%1', index: 0, active: false, width: 39, height: 35, command: 'fish' },
        { id: '%2', index: 1, active: true, width: 48, height: 35, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 88, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 39, height: 36 },
          { type: 'pane', paneId: '%2', width: 48, height: 36 },
        ],
      },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Case C: Cycle guard prevents A -> B -> A oscillation even on adversarial rounding, while pane switch unlocks fresh resize
    socket.sent.length = 0;
    // Switch active pane to %1 (smaller share 39 vs 48) -> triggers fresh resize for %1
    f.host.querySelectorAll('.seam-mobile-pane-tab')[0].click();
    await vi.advanceTimersByTimeAsync(100);
    const afterSwitchResizes = socket.sent.filter((m) => m.type === 'resize-window');
    expect(afterSwitchResizes).toHaveLength(1);
    const req1 = afterSwitchResizes[0];
    // Feed back a layout where tmux rounds back & forth; max 3 unique requests per envelope, never repeating req1
    for (let step = 0; step < 6; step++) {
      const cols = step % 2 === 0 ? 102 : req1.cols - 4;
      sendLayout(socket, {
        windowCols: cols, windowRows: 36, activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: Math.floor(cols * 0.44), height: 35, command: 'fish' },
          { id: '%2', index: 1, active: false, width: cols - 1 - Math.floor(cols * 0.44), height: 35, command: 'bash' },
        ],
        tree: {
          type: 'split', dir: 'row', width: cols, height: 36,
          children: [
            { type: 'pane', paneId: '%1', width: Math.floor(cols * 0.44), height: 36 },
            { type: 'pane', paneId: '%2', width: cols - 1 - Math.floor(cols * 0.44), height: 36 },
          ],
        },
      });
      await vi.advanceTimersByTimeAsync(100);
    }
    const cycleResizes = socket.sent.filter((m) => m.type === 'resize-window').map((m) => `${m.cols}:${m.rows}`);
    expect(cycleResizes.length).toBeLessThanOrEqual(3);
    expect(new Set(cycleResizes).size).toBe(cycleResizes.length);

    session.dispose();
    f.close();
  });

  it('renders Orca-style takeover overlay card & collapsible corner chip on observer lease and reclaims ownership', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket, { sizeLease: 'observer', foreignClient: false });
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1', windowCols: 48, windowRows: 33, zoomed: false, sizeLease: 'observer', inputAllowed: false, foreignClient: false }) });

    // Compact bottom-floating pill overlay (Option D)
    expect(session.leaseBar.hidden).toBe(false);
    expect(session.leaseBar.classList.contains('is-overlay')).toBe(true);
    expect(session.leaseBar.classList.contains('is-driving')).toBe(true);
    expect(session.leaseBar.textContent).toContain('其他端控制中');
    expect(session.leaseBar.querySelector('.seam-takeover-desc')).toBeNull();
    expect(f.terminals[0].options.disableStdin).toBe(true);
    expect(session.send('ls\r')).toBe(false);

    // Minimize into top-right corner chip, then expand back
    session.leaseBar.querySelector('.seam-takeover-min').click();
    expect(session.leaseBar.classList.contains('is-chip')).toBe(true);
    expect(session.leaseBar.textContent).toContain('其他端控制中');
    session.leaseBar.querySelector('.seam-chip-expand').click();
    expect(session.leaseBar.classList.contains('is-overlay')).toBe(true);

    // Click Take back -> sends takeover and enters pending state
    socket.sent.length = 0;
    const btn = session.leaseBar.querySelector('.seam-lease-btn');
    btn.click();
    expect(socket.sent.at(-1)).toEqual({ type: 'takeover' });
    expect(session.leaseBar.querySelector('.seam-lease-btn').disabled).toBe(true);
    expect(session.leaseBar.querySelector('.seam-lease-btn').textContent).toBe('正在接管…');

    // Ownership restored -> overlay hides, input enabled, collapsed state reset for future takeovers
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1', windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false }) });
    expect(session.leaseBar.hidden).toBe(true);
    expect(session.send('pwd\r')).toBe(true);

    // Collapse then lose control again -> card re-surfaces expanded
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1', windowCols: 48, windowRows: 33, zoomed: false, sizeLease: 'observer', inputAllowed: false, foreignClient: false }) });
    session.leaseBar.querySelector('.seam-takeover-min').click();
    expect(session.leaseBar.classList.contains('is-chip')).toBe(true);
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1', windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false }) });
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1', windowCols: 48, windowRows: 33, zoomed: false, sizeLease: 'observer', inputAllowed: false, foreignClient: false }) });
    expect(session.leaseBar.classList.contains('is-overlay')).toBe(true);

    session.dispose();
    f.close();
  });

  it('reconciles split/close DOM in place without detaching unchanged sibling panes and preserves reused dividers', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    const branch1 = pane1.closest('.seam-branch');
    let pane1Removals = 0;
    const observer = new f.win.MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.removedNodes) {
          if (node === pane1 || node === branch1 || node.contains?.(pane1)) pane1Removals++;
        }
      }
    });
    observer.observe(session.treeHost, { childList: true, subtree: true });

    const resetsBefore = f.terminals[0].resets;

    // 1. Split %2 vertically -> R(%1, C(%2, %3))
    sendLayout(socket, {
      windowCols: 120, windowRows: 36, activePaneId: '%3',
      panes: [
        { id: '%1', index: 0, active: false, width: 60, height: 36, command: 'claude' },
        { id: '%2', index: 1, active: false, width: 59, height: 18, command: 'bash' },
        { id: '%3', index: 2, active: true, width: 59, height: 17, command: 'zsh' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          {
            type: 'split', dir: 'col', width: 59, height: 36,
            children: [
              { type: 'pane', paneId: '%2', width: 59, height: 18 },
              { type: 'pane', paneId: '%3', width: 59, height: 17 },
            ],
          },
        ],
      },
    });
    expect(pane1Removals).toBe(0);
    expect(f.host.querySelector('.seam-pane[data-pane-id="%1"]')).toBe(pane1);
    expect(pane1.closest('.seam-branch')).toBe(branch1);
    expect(f.terminals[0].resets).toBe(resetsBefore);

    const pane2 = f.host.querySelector('.seam-pane[data-pane-id="%2"]');
    const branch2 = pane2.closest('.seam-branch');
    let pane2Removals = 0;
    const observer2 = new f.win.MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.removedNodes) {
          if (node === pane2 || node === branch2 || node.contains?.(pane2)) pane2Removals++;
        }
      }
    });
    observer2.observe(session.treeHost, { childList: true, subtree: true });

    // 2. Split %3 horizontally -> R(%1, C(%2, R(%3, %4)))
    sendLayout(socket, {
      windowCols: 120, windowRows: 36, activePaneId: '%4',
      panes: [
        { id: '%1', index: 0, active: false, width: 60, height: 36, command: 'claude' },
        { id: '%2', index: 1, active: false, width: 59, height: 18, command: 'bash' },
        { id: '%3', index: 2, active: false, width: 29, height: 17, command: 'zsh' },
        { id: '%4', index: 3, active: true, width: 29, height: 17, command: 'fish' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          {
            type: 'split', dir: 'col', width: 59, height: 36,
            children: [
              { type: 'pane', paneId: '%2', width: 59, height: 18 },
              {
                type: 'split', dir: 'row', width: 59, height: 17,
                children: [
                  { type: 'pane', paneId: '%3', width: 29, height: 17 },
                  { type: 'pane', paneId: '%4', width: 29, height: 17 },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(pane1Removals).toBe(0);
    expect(pane2Removals).toBe(0);
    expect(f.host.querySelector('.seam-pane[data-pane-id="%1"]')).toBe(pane1);
    expect(f.host.querySelector('.seam-pane[data-pane-id="%2"]')).toBe(pane2);

    // 3. Close %4 -> back to R(%1, C(%2, %3)), unchanged siblings remain undisturbed
    sendLayout(socket, {
      windowCols: 120, windowRows: 36, activePaneId: '%3',
      panes: [
        { id: '%1', index: 0, active: false, width: 60, height: 36, command: 'claude' },
        { id: '%2', index: 1, active: false, width: 59, height: 18, command: 'bash' },
        { id: '%3', index: 2, active: true, width: 59, height: 17, command: 'zsh' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          {
            type: 'split', dir: 'col', width: 59, height: 36,
            children: [
              { type: 'pane', paneId: '%2', width: 59, height: 18 },
              { type: 'pane', paneId: '%3', width: 59, height: 17 },
            ],
          },
        ],
      },
    });
    expect(pane1Removals).toBe(0);
    expect(pane2Removals).toBe(0);

    // Reused outer divider still drags and sends accurate resize-pane-size against live branches/nodes
    socket.sent.length = 0;
    const outerDivider = f.host.querySelector('.seam-divider[data-left-pane="%1"]');
    expect(outerDivider).not.toBeNull();
    outerDivider.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 400, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 440, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toEqual([
      { type: 'resize-pane-size', paneId: '%1', cols: 65 },
    ]);

    // 4. Parallel middle insertion R(%1, %2) -> R(%1, %3, %2) keeps both %1 and %2 in place
    sendLayout(socket, {
      windowCols: 120, windowRows: 36, activePaneId: '%1',
      panes: [
        { id: '%1', index: 0, active: true, width: 60, height: 36, command: 'claude' },
        { id: '%2', index: 1, active: false, width: 59, height: 36, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          { type: 'pane', paneId: '%2', width: 59, height: 36 },
        ],
      },
    });
    pane1Removals = 0;
    pane2Removals = 0;
    sendLayout(socket, {
      windowCols: 120, windowRows: 36, activePaneId: '%1',
      panes: [
        { id: '%1', index: 0, active: true, width: 40, height: 36, command: 'claude' },
        { id: '%3', index: 1, active: false, width: 39, height: 36, command: 'zsh' },
        { id: '%2', index: 2, active: false, width: 39, height: 36, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 120, height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 40, height: 36 },
          { type: 'pane', paneId: '%3', width: 39, height: 36 },
          { type: 'pane', paneId: '%2', width: 39, height: 36 },
        ],
      },
    });
    expect(pane1Removals).toBe(0);
    expect(pane2Removals).toBe(0);

    observer.disconnect();
    observer2.disconnect();
    session.dispose();
    f.close();
  });

  it('avoids gratuitous resize-window when splitting on a settled PC viewport unless text would clip or viewport resizes', async () => {
    vi.useFakeTimers();
    const f = fixture();
    // Exact fit for 2-pane horizontal split (200x40 with pane-border-status top => layoutH = 40, contentH = 39)
    // w = 199*8 + 32 = 1624 -> netW = 16+16+(1-8) = 25 -> floor((1624-25)/8) = 199 cols (with border=0 -> 200 cols? Let's match exact px: 200*8 + 25 = 1625)
    // h = 39*18 + (26+10) = 738 -> netH = 36 - 18 = 18 -> floor((738-18)/18) = 40 rows
    const dims = { w: 200 * 8 + 25, h: 39 * 18 + 36 };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    Object.defineProperties(session.treeHost, {
      clientWidth: { configurable: true, get: () => dims.w },
      clientHeight: { configurable: true, get: () => dims.h },
    });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 200, windowRows: 40, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(socket, {
      windowCols: 200, windowRows: 40, activePaneId: '%2',
      panes: [
        { id: '%1', index: 0, active: false, width: 100, height: 39, command: 'fish' },
        { id: '%2', index: 1, active: true, width: 99, height: 39, command: 'bash' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 200, height: 40,
        children: [
          { type: 'pane', paneId: '%1', width: 100, height: 40 },
          { type: 'pane', paneId: '%2', width: 99, height: 40 },
        ],
      },
    });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 100, rows: 39, text: 'p1' }) });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 99, rows: 39, text: 'p2' }) });
    await vi.advanceTimersByTimeAsync(120);
    socket.sent.length = 0;

    // Split %2 vertically (R(%1, C(%2, %3))) with pane-border-status top -> idealRows drops 40->39 due to padding,
    // but compressible breathing padding (minNetHeightPx) still fits all 40 window rows cleanly -> NO resize-window!
    sendLayout(socket, {
      windowCols: 200, windowRows: 40, activePaneId: '%3',
      panes: [
        { id: '%1', index: 0, active: false, width: 100, height: 39, command: 'fish' },
        { id: '%2', index: 1, active: false, width: 99, height: 19, command: 'bash' },
        { id: '%3', index: 2, active: true, width: 99, height: 18, command: 'zsh' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 200, height: 40,
        children: [
          { type: 'pane', paneId: '%1', width: 100, height: 40 },
          {
            type: 'split', dir: 'col', width: 99, height: 40,
            children: [
              { type: 'pane', paneId: '%2', width: 99, height: 20 },
              { type: 'pane', paneId: '%3', width: 99, height: 19 },
            ],
          },
        ],
      },
    });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%3', seq: 0, cols: 99, rows: 18, text: 'p3' }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Split %3 horizontally (R(%1, C(%2, R(%3, %4)))) -> idealCols drops 200->199 due to padding,
    // still fits minNetWidthPx cleanly -> STILL NO resize-window!
    sendLayout(socket, {
      windowCols: 200, windowRows: 40, activePaneId: '%4',
      panes: [
        { id: '%1', index: 0, active: false, width: 100, height: 39, command: 'fish' },
        { id: '%2', index: 1, active: false, width: 99, height: 19, command: 'bash' },
        { id: '%3', index: 2, active: false, width: 49, height: 18, command: 'zsh' },
        { id: '%4', index: 3, active: true, width: 49, height: 18, command: 'fish' },
      ],
      tree: {
        type: 'split', dir: 'row', width: 200, height: 40,
        children: [
          { type: 'pane', paneId: '%1', width: 100, height: 40 },
          {
            type: 'split', dir: 'col', width: 99, height: 40,
            children: [
              { type: 'pane', paneId: '%2', width: 99, height: 20 },
              {
                type: 'split', dir: 'row', width: 99, height: 19,
                children: [
                  { type: 'pane', paneId: '%3', width: 49, height: 19 },
                  { type: 'pane', paneId: '%4', width: 49, height: 19 },
                ],
              },
            ],
          },
        ],
      },
    });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%4', seq: 0, cols: 49, rows: 18, text: 'p4' }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);

    // Actual browser viewport resize invalidates _settledViewportEnv -> resize-window IS sent
    dims.w = 180 * 8 + 34;
    session.fit();
    await vi.advanceTimersByTimeAsync(120);
    expect(socket.sent.filter((m) => m.type === 'resize-window')).toEqual([
      { type: 'resize-window', cols: 180, rows: 39 },
    ]);

    // Deep vertical stack with border=off exceeding minNetHeightPx -> resize-window IS sent to prevent clipping
    dims.w = 200 * 8 + 16;
    dims.h = 40 * 18 + 36;
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 200, windowRows: 40, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(socket, {
      windowCols: 200, windowRows: 40, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 200, height: 40, command: 'fish' }],
      tree: { type: 'pane', paneId: '%1', width: 200, height: 40 },
    });
    await vi.advanceTimersByTimeAsync(120);
    socket.sent.length = 0;

    // 4 stacked panes with border=off (layoutH === pane.height) -> minNetHeightPx adds 3*(32-17) = 45px+ > 1 row slack
    sendLayout(socket, {
      windowCols: 200, windowRows: 40, activePaneId: '%4',
      panes: [
        { id: '%1', index: 0, active: false, width: 200, height: 10, command: 'fish' },
        { id: '%2', index: 1, active: false, width: 200, height: 9, command: 'bash' },
        { id: '%3', index: 2, active: false, width: 200, height: 9, command: 'zsh' },
        { id: '%4', index: 3, active: true, width: 200, height: 9, command: 'sh' },
      ],
      tree: {
        type: 'split', dir: 'col', width: 200, height: 40,
        children: [
          { type: 'pane', paneId: '%1', width: 200, height: 10 },
          { type: 'pane', paneId: '%2', width: 200, height: 9 },
          { type: 'pane', paneId: '%3', width: 200, height: 9 },
          { type: 'pane', paneId: '%4', width: 200, height: 9 },
        ],
      },
    });
    for (const id of ['%2', '%3', '%4']) {
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: id, seq: 0, cols: 200, rows: 9, text: id }) });
    }
    await vi.advanceTimersByTimeAsync(120);
    const clipResizes = socket.sent.filter((m) => m.type === 'resize-window');
    expect(clipResizes).toHaveLength(1);
    expect(clipResizes[0].rows).toBeLessThan(40);

    session.dispose();
    f.close();
  });

  it('places DEC 2026 sync update after RIS, skips term.reset() for RIS, skips initial refresh SIGWINCH within padding tolerance, and binds allowTransparency to non-zero transparency', async () => {
    const f = fixture();
    let transparency = 0;
    f.win.Theme.getTransparency = () => transparency;
    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target } });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    expect(f.terminals[0].options.allowTransparency).toBe(false);
    const resetsBefore = f.terminals[0].resets;
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 60, rows: 36, historyLines: 20, historyTotal: 90, text: '\x1bcUPDATED' }) });
    expect(f.terminals[0].resets).toBe(resetsBefore);
    expect(session.panes.get('%1').historyLines).toBe(20);
    expect(session.panes.get('%1').historyTotal).toBe(90);
    const risWrite = new TextDecoder().decode(f.terminals[0].writes.at(-1));
    expect(risWrite).toBe('\x1bc\x1b[?2026hUPDATED\x1b[?2026l');

    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 2, cols: 60, rows: 36, text: 'PLAIN' }) });
    expect(f.terminals[0].resets).toBe(resetsBefore + 1);
    const plainWrite = new TextDecoder().decode(f.terminals[0].writes.at(-1));
    expect(plainWrite).toBe('PLAIN');

    transparency = 0.25;
    f.win.document.dispatchEvent(new f.win.Event('tmux-theme-change'));
    expect(f.terminals[0].options.allowTransparency).toBe(true);
    session.dispose();
    f.close();

    // Fresh page load / refresh where windowCols=200 fits [idealCols(199) - 2, maxCols(200)]: ZERO resize-window sent!
    vi.useFakeTimers();
    const fRefresh = fixture();
    Object.defineProperties(fRefresh.host, { clientWidth: { configurable: true, value: 200 * 8 + 10 }, clientHeight: { configurable: true, value: 40 * 18 + 38 } });
    const sRefresh = new SeamWindowSession(fRefresh.win, { container: fRefresh.host, target: { ...target } });
    await sRefresh.ready;
    const sockRefresh = fRefresh.sockets[0];
    sockRefresh.readyState = 1;
    sockRefresh.onopen?.();
    sockRefresh.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 200, windowRows: 40, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(sockRefresh, {
      windowCols: 200, windowRows: 40, activePaneId: '%1',
      panes: [
        { id: '%1', index: 0, active: true, width: 100, height: 39, command: 'agy' },
        { id: '%2', index: 1, active: false, width: 99, height: 39, command: 'zsh' },
      ],
      tree: { type: 'split', dir: 'row', width: 200, height: 40, children: [{ type: 'pane', paneId: '%1', width: 100, height: 40 }, { type: 'pane', paneId: '%2', width: 99, height: 40 }] },
    });
    sockRefresh.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 100, rows: 39, text: '\x1bcA' }) });
    sockRefresh.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 99, rows: 39, text: '\x1bcB' }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(sockRefresh.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);
    sRefresh.dispose();
    fRefresh.close();
    vi.useRealTimers();

    const f2 = fixture();
    f2.win.Theme.getTransparency = () => 0.3;
    const s2 = new SeamWindowSession(f2.win, { container: f2.host, target: { ...target } });
    await s2.ready;
    hydrateWindow(f2.sockets[0]);
    expect(f2.terminals[0].options.allowTransparency).toBe(true);
    s2.dispose();
    f2.close();
  });

  it('syncs Orca AgentIcons, live agent status indicator, and stripped titles onto pane top bars', async () => {
    const f = fixture({ runScripts: true });
    f.win.eval(readFileSync('plugins/ui/client/js/agent-icons-data.js', 'utf8'));
    f.win.eval(readFileSync('plugins/ui/client/js/agent-status.js', 'utf8'));

    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target } });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true,
    }) });
    sendLayout(socket, {
      panes: [
        { id: '%1', index: 0, active: true, width: 60, height: 36, cwd: '/srv/repo', command: 'node', title: '⠐ 🐋 解释 MAS 的 HWID' },
        { id: '%2', index: 1, active: false, width: 59, height: 36, cwd: '/srv/repo', command: 'agy', label: '自更新', title: 'agy ~/srv/repo' },
      ],
    });

    const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    const pane2 = f.host.querySelector('.seam-pane[data-pane-id="%2"]');
    expect(pane2.querySelector('.pane-proc-ico .agent-app-icon.is-kind-antigravity img.agent-app-img')).not.toBeNull();
    expect(pane2.querySelector('.pane-title').textContent).toBe('自更新');
    expect(pane2.querySelector('.pane-agent-state').hidden).toBe(true);

    // Inject backend snapshot classifying %1 as dsh (working)
    f.win.AgentStatus.setSnapshot('dev', {
      hasAgents: true,
      panes: {
        '%1': { paneId: '%1', agentType: 'dsh', appKind: 'dsh', status: 'working', unread: false },
      },
      windows: {},
      sessions: {},
    });

    expect(pane1.querySelector('.pane-proc-ico .agent-app-icon.is-kind-dsh img.agent-app-img')).not.toBeNull();
    expect(pane1.querySelector('.pane-agent-state').hidden).toBe(false);
    expect(pane1.querySelector('.pane-agent-state .agent-state-ico.is-working')).not.toBeNull();
    expect(pane1.querySelector('.pane-title').textContent).toBe('🐋 解释 MAS 的 HWID');
    expect(pane1.querySelector('.pane-cmd-chip').textContent).toBe('DeepSeek Harness');

    // Unread done shows green check in pane header; once acknowledged, it hides immediately
    const recentTs = Date.now();
    f.win.AgentStatus.setSnapshot('dev', {
      hasAgents: true,
      panes: {
        '%1': { paneId: '%1', agentType: 'dsh', appKind: 'dsh', status: 'done', unread: true, updatedAt: recentTs },
      },
      windows: { '@1': { windowId: '@1', status: 'done', unread: true, agentCount: 1, updatedAt: recentTs } },
      sessions: { '$1': { sessionId: '$1', status: 'done', unread: true, agentCount: 1, updatedAt: recentTs } },
    });
    expect(pane1.querySelector('.pane-agent-state').hidden).toBe(false);
    expect(pane1.querySelector('.pane-agent-state .agent-state-ico.is-done.is-unread')).not.toBeNull();

    f.win.AgentStatus.acknowledge('dev', { windowId: '@1', paneId: '%1' });
    expect(pane1.querySelector('.pane-agent-state').hidden).toBe(true);
    expect(pane1.querySelector('.pane-agent-state').innerHTML).toBe('');

    session.dispose();
    f.close();
  });

  it('connects without waiting for fonts, defers secondary WebGL addons, and releases/re-attaches WebGL on setParked', async () => {
    const f = fixture();
    let resolveLateFont;
    f.win.TerminalFonts = {
      coreReady: (ms) => ms === 0 ? new Promise((r) => { resolveLateFont = r; }) : Promise.resolve(null),
      ensure: () => Promise.resolve(false),
    };
    const webglAddons = [];
    f.win.WebglAddon = {
      WebglAddon: class {
        constructor() { this.disposed = false; webglAddons.push(this); }
        onContextLoss() {}
        dispose() { this.disposed = true; }
      },
    };

    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target } });
    // ready resolves before font finishes -> WebSocket opens immediately without blocking behind fonts!
    await session.ready;
    expect(f.sockets).toHaveLength(1);
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Active pane %1 gets WebGL synchronously; secondary pane %2 is deferred one tick!
    expect(webglAddons).toHaveLength(1);
    expect(session.panes.get('%1').webglAddon).toBe(webglAddons[0]);
    expect(session.panes.get('%2').webglAddon).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(webglAddons).toHaveLength(2);
    expect(session.panes.get('%2').webglAddon).toBe(webglAddons[1]);

    // Late font resolves -> updates fontFamily and clears atlas cleanly
    resolveLateFont(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(session.fontReady).toBe(true);
    expect(f.terminals[0].options.fontFamily).toContain('Anymux Mono');

    // Parking retains WebGL contexts via LRU (<= 6 contexts) and sends background visibility
    session.setParked(true);
    expect(webglAddons.every((a) => !a.disposed)).toBe(true);
    expect(session.panes.get('%1').webglAddon).toBe(webglAddons[0]);
    expect(session.panes.get('%2').webglAddon).toBe(webglAddons[1]);
    expect(socket.sent.at(-1)).toEqual({ type: 'visibility', visible: true, background: true });

    // Unparking restores foreground visibility and keeps retained WebGL addons synchronously with zero churn
    session.setParked(false);
    expect(socket.sent.at(-1)).toEqual({ type: 'visibility', visible: true, background: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(webglAddons).toHaveLength(2);
    expect(session.panes.get('%1').webglAddon).toBe(webglAddons[0]);
    expect(session.panes.get('%2').webglAddon).toBe(webglAddons[1]);

    session.dispose();
    f.close();
  });

  it('evicts oldest hidden WebGL contexts beyond LRU cap, disposes WebGL + calls WEBGL_lose_context after grace delay, and skips redundant resize on same-size reveal', async () => {
    const f = fixture();
    const {
      MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS,
      HIDDEN_WEBGL_DISPOSE_DELAY_MS,
      createHiddenWebglRetentionRegistry,
    } = await import('../../plugins/workbench/client/terminal/webgl-retention.js');
    expect(MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS).toBe(2);
    expect(HIDDEN_WEBGL_DISPOSE_DELAY_MS).toBeGreaterThanOrEqual(5_000);
    expect(HIDDEN_WEBGL_DISPOSE_DELAY_MS).toBeLessThanOrEqual(8_000);
    const registry = createHiddenWebglRetentionRegistry({ maxRetained: 2, disposeDelayMs: 45 });
    const webglAddons = [];
    const canvases = [];
    const loseContextFns = [];
    f.win.WebglAddon = {
      WebglAddon: class {
        constructor() { this.disposed = false; this._lossHandlers = []; webglAddons.push(this); }
        onContextLoss(fn) { if (typeof fn === 'function') this._lossHandlers.push(fn); }
        triggerLoss() { this._lossHandlers.forEach((fn) => fn()); }
        dispose() { this.disposed = true; }
      },
    };
    const origCreate = f.win.Terminal;
    f.win.Terminal = class extends origCreate {
      constructor(opts) {
        super(opts);
        const canvas = { width: 800, height: 600, isConnected: true };
        const loseContext = vi.fn();
        loseContextFns.push(loseContext);
        const gl = {
          canvas,
          isContextLost: () => false,
          getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext } : null),
        };
        canvases.push(canvas);
        this._core = {
          ...this._core,
          _renderService: {
            dimensions: { css: { cell: { width: 8.4, height: 18 } }, device: { canvas: { width: 800, height: 600 } } },
            _renderer: { value: { _canvas: canvas, _gl: gl, handleDevicePixelRatioChange: vi.fn(), handleResize: vi.fn() } },
          },
        };
      }
    };

    const s1 = new SeamWindowSession(f.win, { container: f.host, target: { ...target, windowId: '@1' }, webglRetentionRegistry: registry });
    const s2 = new SeamWindowSession(f.win, { container: f.host, target: { ...target, windowId: '@2' }, webglRetentionRegistry: registry });
    const s3 = new SeamWindowSession(f.win, { container: f.host, target: { ...target, windowId: '@3' }, webglRetentionRegistry: registry });
    await Promise.all([s1.ready, s2.ready, s3.ready]);
    hydrateWindow(f.sockets[0]);
    hydrateWindow(f.sockets[1]);
    hydrateWindow(f.sockets[2]);
    await new Promise((r) => setTimeout(r, 10));

    // Park s1 (panes %1, %2) -> retained inside grace delay (no premature dispose)
    const s1Addon1 = s1.panes.get('%1').webglAddon;
    const s1Addon2 = s1.panes.get('%2').webglAddon;
    s1.setParked(true);
    expect(registry.size).toBe(2);
    expect(s1Addon1.disposed).toBe(false);
    expect(s1Addon2.disposed).toBe(false);
    expect(loseContextFns[0]).not.toHaveBeenCalled();

    // Unparking BEFORE grace delay restores retained WebGL contexts synchronously with zero churn
    s1.setParked(false);
    expect(registry.size).toBe(0);
    expect(s1.panes.get('%1').webglAddon).toBe(s1Addon1);
    expect(s1Addon1.disposed).toBe(false);

    // Park again and wait past the grace delay -> full addon.dispose() + WEBGL_lose_context.loseContext()
    s1.setParked(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(registry.size).toBe(0);
    expect(s1Addon1.disposed).toBe(true);
    expect(s1Addon2.disposed).toBe(true);
    expect(s1.panes.get('%1').webglAddon).toBeNull();
    expect(s1.panes.get('%2').webglAddon).toBeNull();
    expect(loseContextFns[0]).toHaveBeenCalledTimes(1);
    expect(loseContextFns[1]).toHaveBeenCalledTimes(1);

    // Unparking after grace disposal skips redundant resize-window when pixel box is unchanged and lazily re-attaches WebGL
    f.sockets[0].sent.length = 0;
    s1.setParked(false);
    expect(s1.panes.get('%1').webglAddon).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(f.sockets[0].sent.some((m) => m.type === 'resize-window')).toBe(false);
    expect(s1.panes.get('%1').webglAddon).not.toBeNull();
    expect(s1.panes.get('%2').webglAddon).not.toBeNull();

    // Parking s1 then s2 evicts s1's oldest hidden WebGL contexts immediately beyond maxRetained=2
    const s1Reattached1 = s1.panes.get('%1').webglAddon;
    const s1Reattached2 = s1.panes.get('%2').webglAddon;
    s1.setParked(true);
    s2.setParked(true);
    expect(s1Reattached1.disposed).toBe(true);
    expect(s1Reattached2.disposed).toBe(true);
    expect(s1.panes.get('%1').webglAddon).toBeNull();
    expect(s1.panes.get('%2').webglAddon).toBeNull();
    expect(s2.panes.get('%1').webglAddon).not.toBeNull();

    // Unparking an LRU-evicted session defers WebglAddon construction instead of blocking the reveal frame
    s1.setParked(false);
    expect(s1.panes.get('%1').webglAddon).toBeNull();
    await new Promise((r) => setTimeout(r, 15));
    expect(s1.panes.get('%1').webglAddon).not.toBeNull();

    // Context loss on a disconnected pane must not re-attach a zombie WebglAddon while hidden
    const s1Pane1 = s1.panes.get('%1');
    const activeAddon = s1Pane1.webglAddon;
    const countBeforeLoss = webglAddons.length;
    s1Pane1.body.remove();
    activeAddon.triggerLoss();
    await new Promise((r) => setTimeout(r, 150));
    expect(s1Pane1.webglAddon).toBeNull();
    expect(webglAddons.length).toBe(countBeforeLoss);

    s1.dispose();
    s2.dispose();
    s3.dispose();
    f.close();
  });

  it.each([
    { name: 'Mac WebGL at 80 ms', age: 80, flushes: 1 },
    { name: 'renderer changed during parse', failRefresh: true, flushes: 1 },
    { name: 'expired input', age: 81 },
    { name: 'ordinary browser', browser: true },
    { name: 'mobile layout', mobile: true },
    { name: 'inactive pane', inactive: true },
    { name: 'paused renderer', paused: true },
    { name: 'synchronized output', sync: true },
    { name: 'large output', text: 'x'.repeat(4097) },
    { name: 'unsolicited output', noInput: true },
  ])('only accelerates the first eligible key echo ($name)', async ({
    age = 1, browser, mobile, inactive, paused, sync, text = 'x', noInput, flushes = 0, failRefresh,
  }) => {
    const f = fixture();
    if (!browser) f.win.__anymuxNativeTerminal = false;
    f.win.MobileUI.isMobile = () => Boolean(mobile);
    f.win.WebglAddon = { WebglAddon: class { onContextLoss() {} dispose() {} } };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      const { term, webglAddon } = session.panes.get('%1');
      expect(webglAddon).toBeTruthy();
      const refresh = vi.fn(), cancelAnimationFrame = vi.fn();
      if (failRefresh) refresh.mockImplementation(() => { throw new Error('renderer changed'); });
      const fallback = vi.spyOn(term, 'refresh');
      Object.assign(term._core._renderService, {
        _isPaused: paused, _coreService: { decPrivateModes: { synchronizedOutput: sync } },
        _renderDebouncer: { _animationFrame: 42, _rowStart: 0, _rowEnd: 0, _innerRefresh: refresh,
          _coreBrowserService: { window: { cancelAnimationFrame } } },
      });
      const now = vi.spyOn(f.win.performance, 'now').mockReturnValue(100);
      if (!noInput) term._core.coreService.triggerDataEvent('x', true);
      if (inactive) sendLayout(socket, { activePaneId: '%2' });
      now.mockReturnValue(100 + age);
      for (const [seq, payload] of [[1, text], [2, 'tail']]) {
        socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq, text: payload }) });
        await Promise.resolve();
        expect(new TextDecoder().decode(term.writes.at(-1))).toBe(payload);
        expect(refresh).toHaveBeenCalledTimes(flushes);
        expect(cancelAnimationFrame).toHaveBeenCalledTimes(failRefresh ? 0 : flushes);
        if (failRefresh) expect(fallback).toHaveBeenCalledWith(0, term.rows - 1);
      }
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('uses the cached layout mode on output and updates the history pill only when its state changes', async () => {
    const f = fixture();
    const isMobile = vi.spyOn(f.win.MobileUI, 'isMobile');
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      const pane = session.panes.get('%1');
      const { historyPill, term } = pane;
      const observer = new f.win.MutationObserver(() => {});
      observer.observe(historyPill, { childList: true, attributes: true });
      isMobile.mockClear();
      socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: '\x1b[?1006h' }) });
      term.listeners.writeParsed();
      expect(pane.mobileModes.sgrMouseMode).toBe(false);
      expect(isMobile).not.toHaveBeenCalled();
      expect(observer.takeRecords()).toHaveLength(0);
      pane.historyLoading = true;
      term.listeners.writeParsed();
      expect(historyPill.hidden).toBe(false);
      expect(historyPill.textContent).toContain('正在加载');
      observer.takeRecords();
      term.listeners.writeParsed();
      expect(observer.takeRecords()).toHaveLength(0);
      observer.disconnect();

      isMobile.mockReturnValue(true);
      f.win.dispatchEvent(new f.win.Event('resize'));
      isMobile.mockClear();
      socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 2, text: '\x1b[?1006h' }) });
      term.listeners.writeParsed();
      expect(pane.mobileModes.sgrMouseMode).toBe(true);
      expect(isMobile).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('uses Orca TUI wheel smoothing, batches replayed wheel input, throttles hover mousemove, and flushes live output via microtask', async () => {
    const f = fixture();
    const rafSpy = vi.fn(() => 999);
    f.win.requestAnimationFrame = rafSpy;

    const session = new SeamWindowSession(f.win, { container: f.host, target: { ...target } });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const term = f.terminals[0];
    // Terminal rendering options aligned with Orca
    expect(term.options.rescaleOverlappingGlyphs).toBe(false);
    expect(term.options.scrollSensitivity).toBe(1.15);
    expect(term.options.fastScrollSensitivity).toBe(5);
    expect(term.options.fontFamily).toContain("ui-monospace, 'SFMono-Regular', 'Menlo', monospace");

    // Live output flushes via microtask without waiting for requestAnimationFrame
    rafSpy.mockClear();
    socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: 'fast-frame' }) });
    await Promise.resolve();
    expect(new TextDecoder().decode(term.writes.at(-1))).toBe('fast-frame');
    expect(rafSpy).not.toHaveBeenCalled();

    // Emulate xterm's DOM wheel listener forwarding replayed DOM_DELTA_LINE events
    term.modes.mouseTrackingMode = 'sgr';
    term.element.addEventListener('wheel', (event) => {
      if (event.__anymuxReplayedWheelEvent && event.deltaMode === 1 && event.deltaY !== 0) {
        const btn = event.deltaY < 0 ? 64 : 65;
        term._core.coreService.triggerDataEvent(`\x1b[<${btn};10;10M`, true);
      }
    });

    socket.sent.length = 0;
    // Small trackpad pixel scroll (<50px, 36px / 18px cellHeight = 2 rows) should NOT suffer 0.3x attenuation
    const wheelDown = new f.win.WheelEvent('wheel', {
      deltaY: 36, deltaMode: 0, bubbles: true, cancelable: true, clientX: 40, clientY: 40,
    });
    Object.defineProperty(wheelDown, 'currentTarget', { value: term.element });
    expect(term._customWheelHandler(wheelDown)).toBe(false);
    expect(wheelDown.defaultPrevented).toBe(true);
    await Promise.resolve();
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([
      { type: 'input', paneId: '%1', data: '\x1b[<65;10;10M\x1b[<65;10;10M' },
    ]);

    // Direction reversal clears fractional/queued accumulators and scrolls opposite immediately
    socket.sent.length = 0;
    const wheelUp = new f.win.WheelEvent('wheel', {
      deltaY: -18, deltaMode: 0, bubbles: true, cancelable: true, clientX: 40, clientY: 40,
    });
    Object.defineProperty(wheelUp, 'currentTarget', { value: term.element });
    expect(term._customWheelHandler(wheelUp)).toBe(false);
    await Promise.resolve();
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([
      { type: 'input', paneId: '%1', data: '\x1b[<64;10;10M' },
    ]);

    // ?1003h hover mousemove throttles/coalesces to latest coordinate every 16ms while clicks stay synchronous
    vi.useFakeTimers();
    socket.sent.length = 0;
    const entry = session.panes.get('%1');
    for (const seq of ['\x1b[<35;1;1M', '\x1b[<35;2;2M', '\x1b[<35;8;9M']) {
      entry.body.dispatchEvent(new f.win.MouseEvent('mousemove', { bubbles: true }));
      term._core.coreService.triggerDataEvent(seq, true);
      await Promise.resolve();
    }
    expect(socket.sent.filter((m) => m.type === 'input')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(16);
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([
      { type: 'input', paneId: '%1', data: '\x1b[<35;8;9M' },
    ]);

    socket.sent.length = 0;
    entry.body.dispatchEvent(new f.win.MouseEvent('mousedown', { bubbles: true }));
    term._core.coreService.triggerDataEvent('\x1b[<0;8;9M', true);
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([
      { type: 'input', paneId: '%1', data: '\x1b[<0;8;9M' },
    ]);

    // Standalone installTuiWheelHandler cleanup restores default handler
    const cleanup = installTuiWheelHandler(term, { global: f.win });
    cleanup();
    expect(term._customWheelHandler(wheelUp)).toBe(true);

    session.dispose();
    f.close();
  });

  it('supports per-pane takeover overlays, single-pane takeback actions, mobile viewport fit-scale & sticky Ctrl', async () => {
    const f = fixture();
    const stickyStates = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: { ...target },
      onStickyModifierChange: (s) => stickyStates.push(s),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Desktop receives paneLeases where %2 is driven by mobile while %1 stays interactive
    socket.onmessage({ data: JSON.stringify({
      type: 'size-lease',
      protocol: 1,
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      sizeLease: 'owner',
      inputAllowed: true,
      foreignClient: false,
      paneLeases: {
        '%1': { owner: true, inputAllowed: true },
        '%2': { owner: false, inputAllowed: false, driverDevice: 'mobile' },
      },
    }) });

    const pane1El = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    const pane2El = f.host.querySelector('.seam-pane[data-pane-id="%2"]');
    expect(pane1El.querySelector('.seam-pane-takeover').hidden).toBe(true);
    expect(pane2El.querySelector('.seam-pane-takeover').hidden).toBe(false);
    expect(pane2El.querySelector('.seam-pane-takeover').textContent).toContain('手机端控制中');
    expect(pane2El.querySelector('.seam-pane-takeover .seam-takeover-desc')).toBeNull();
    expect(session.send('ok', true, '%1')).toBe(true);
    expect(session.send('blocked', true, '%2')).toBe(false);

    // Clicking per-pane takeover button requests takeover only for %2
    socket.sent.length = 0;
    pane2El.querySelector('.seam-pane-takeover .seam-lease-btn.is-primary').click();
    expect(socket.sent.at(-1)).toEqual({ type: 'takeover', paneId: '%2' });

    // Sticky Ctrl converts next lowercase letter to control byte and disarms
    socket.sent.length = 0;
    session.setStickyModifier('ctrl', true);
    expect(session.send('c', true, '%1')).toBe(true);
    expect(socket.sent.at(-1)).toEqual({ type: 'input', paneId: '%1', data: '\x03' });
    expect(stickyStates).toEqual([{ ctrl: true }, { ctrl: false }]);

    // Mobile follow-peer shows corner pill and scales wide desktop pane to fit narrow container
    f.win.MobileUI = { isMobile: () => true };
    const pane1Body = pane1El.querySelector('.pane-body');
    Object.defineProperties(pane1Body, { clientWidth: { configurable: true, value: 360 }, clientHeight: { configurable: true, value: 600 } });
    f.terminals[0].cols = 120;
    f.terminals[0].rows = 36;
    session._syncMobileViewportTransform(session.panes.get('%1'));
    expect(f.terminals[0].element.style.transform).toContain('scale(');
    socket.onmessage({ data: JSON.stringify({
      type: 'size-lease',
      protocol: 1,
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      sizeLease: 'follow-peer',
      inputAllowed: true,
      foreignClient: false,
      paneLeases: { '%1': { owner: true, inputAllowed: true }, '%2': { owner: false, inputAllowed: false, driverDevice: 'desktop' } },
    }) });
    expect(session.leaseBar.hidden).toBe(false);
    expect(session.leaseBar.textContent).toContain('适配尺寸');

    // Mobile locally pinned pane is preserved across follow-peer layout updates where desktop pane %1 remains active
    session.selectPane('%2');
    sendLayout(socket, { activePaneId: '%1' });
    expect(session.activePaneId).toBe('%2');

    session.dispose();
    f.close();
  });

  it('keeps disableStdin false and preserves scrollback offset during live re-snapshots', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);
    const term1 = f.terminals[0];
    expect(term1.options.disableStdin).toBe(false);

    // Track every disableStdin toggle during an async re-snapshot
    const toggledTrueDuringLiveResync = [];
    let currentDisable = term1.options.disableStdin;
    Object.defineProperty(term1.options, 'disableStdin', {
      configurable: true,
      get: () => currentDisable,
      set: (val) => {
        currentDisable = val;
        if (val === true) toggledTrueDuringLiveResync.push(val);
      },
    });

    // Simulate user scrolled up 30 lines from bottom (baseY=100, viewportY=70)
    term1.buffer.active.baseY = 100;
    term1.buffer.active.viewportY = 70;
    let deferredDone = null;
    term1.write = (_data, done) => { deferredDone = done; };

    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 60, rows: 30, text: 'resync' }) });
    // Even while restoring mid-write, everHydrated pane must NOT flip disableStdin to true
    expect(toggledTrueDuringLiveResync).toHaveLength(0);
    expect(currentDisable).toBe(false);
    // While restoring, send() still safely queues/blocks user typing
    expect(session.send('x', true, '%1')).toBe(false);

    // Snapshot write finishes and updates buffer baseY -> viewportY preserved 30 lines from bottom
    term1.buffer.active.baseY = 110;
    term1.buffer.active.viewportY = 110;
    deferredDone();
    expect(term1.scrolledToLines.at(-1)).toBe(80);
    expect(currentDisable).toBe(false);

    // Observer / disconnect transitions DO still re-lock disableStdin = true
    socket.onmessage({ data: JSON.stringify({ type: 'size-lease', protocol: 1, sizeLease: 'observer', inputAllowed: false, windowCols: 60, windowRows: 30, zoomed: false }) });
    expect(currentDisable).toBe(true);

    session.dispose();
    f.close();
  });

  it('blocks synthetic mousedown after mobile swipe, pinch, double-tap reset, and rail taps, while allowing clean tap & mobile keyboard reopen', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    hydrateWindow(f.sockets[0]);
    const term1 = f.terminals[0];
    expect(term1.options.rescaleOverlappingGlyphs).toBe(true);
    const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    const body1 = pane1.querySelector('.pane-body');
    const rail1 = pane1.querySelector('.seam-rail');

    const dispatchTouch = (type, touches) => {
      const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: touches });
      body1.dispatchEvent(ev);
      return ev;
    };
    const dispatchMouseDown = () => {
      const ev = new f.win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
      body1.dispatchEvent(ev);
      return ev;
    };

    // 1. Diagonal/horizontal swipe on non-scaled pane -> prevents default & suppresses trailing mousedown
    dispatchTouch('touchstart', [{ clientX: 100, clientY: 200 }]);
    const hMove = dispatchTouch('touchmove', [{ clientX: 145, clientY: 204 }]);
    expect(hMove.defaultPrevented).toBe(true);
    dispatchTouch('touchend', []);
    expect(dispatchMouseDown().defaultPrevented).toBe(true);

    // 2. Vertical swipe -> suppresses trailing mousedown
    dispatchTouch('touchstart', [{ clientX: 100, clientY: 200 }]);
    dispatchTouch('touchmove', [{ clientX: 100, clientY: 140 }]);
    dispatchTouch('touchend', []);
    expect(dispatchMouseDown().defaultPrevented).toBe(true);

    // 3. Multi-touch pinch -> suppresses trailing mousedown after finger lift
    dispatchTouch('touchstart', [{ clientX: 80, clientY: 200 }, { clientX: 160, clientY: 200 }]);
    dispatchTouch('touchmove', [{ clientX: 60, clientY: 200 }, { clientX: 200, clientY: 200 }]);
    dispatchTouch('touchend', [{ clientX: 60, clientY: 200 }]);
    dispatchTouch('touchend', []);
    expect(dispatchMouseDown().defaultPrevented).toBe(true);

    // 4. Double-tap zoom reset blocks mousedown so it does not open keyboard
    const entry1 = session.panes.get('%1');
    entry1.userScale = 2;
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 220 }]);
    dispatchTouch('touchend', []);
    dispatchTouch('touchstart', [{ clientX: 122, clientY: 222 }]);
    dispatchTouch('touchend', []);
    expect(entry1.userScale).toBe(1);
    expect(dispatchMouseDown().defaultPrevented).toBe(true);

    // 5. Clicking pane rail on mobile does NOT focus term
    let focusCalls = 0;
    const origFocus = term1.focus.bind(term1);
    term1.focus = () => { focusCalls += 1; origFocus(); };
    rail1.dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
    expect(focusCalls).toBe(0);

    // 6. On mobile, synthetic mousedown on pane-body is always blocked so xterm never steals IME focus
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(800);
      dispatchTouch('touchstart', [{ clientX: 150, clientY: 250 }]);
      dispatchTouch('touchend', []);
      expect(dispatchMouseDown().defaultPrevented).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 7. session.focus() on mobile blurs stale focus, clears inputmode=none, and re-focuses textarea
    let blurCalls = 0;
    const origBlur = term1.textarea.blur.bind(term1.textarea);
    term1.textarea.focus();
    Object.defineProperty(f.win.document, 'activeElement', { configurable: true, value: term1.textarea });
    term1.textarea.blur = () => { blurCalls += 1; origBlur(); };
    f.win.document.documentElement.classList.remove('mobile-keyboard-open');
    session.focus('%1');
    expect(blurCalls).toBe(1);
    expect(focusCalls).toBe(1);
    expect(term1.textarea.getAttribute('inputmode')).toBeNull();

    session.dispose();
    f.close();
  });

  it('reassembles 0x03 snapshot chunks, sends batched output ACKs, reports pane-focus, and auto-expands history on scroll to top', async () => {
    const f = fixture();
    const actions = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: { ...target },
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    await session.ready;
    const socket = f.sockets[0];
    expect(socket.url).toContain('ack=1');
    hydrateWindow(socket);

    const term1 = f.terminals[0];
    expect(term1.options.scrollback).toBe(2000);
    expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%1')).toBe(true);

    // Batched output ACK sends cumulative rendered bytes after 4ms timer
    vi.useFakeTimers();
    try {
      socket.sent.length = 0;
      socket.onmessage({ data: encodeOutputBinary({ paneId: '%1', seq: 1, text: 'hello-ack' }) });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(socket.sent.some((m) => m.type === 'ack' && m.paneId === '%1' && m.bytes === 9)).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 0x03 chunked snapshot reassembly preserves full payload & updates historyTotal/historyLines
    const makeChunk = ({ paneId, seq, cols, rows, historyLines, historyTotal, chunkIndex, chunkCount, text }) => {
      const payload = new TextEncoder().encode(text);
      const buf = new ArrayBuffer(25 + payload.byteLength);
      const view = new DataView(buf);
      view.setUint8(0, 0x03);
      view.setUint32(1, Number(String(paneId).replace('%', '')), false);
      view.setUint32(5, seq, false);
      view.setUint16(9, cols, false);
      view.setUint16(11, rows, false);
      view.setUint32(13, historyLines, false);
      view.setUint32(17, historyTotal, false);
      view.setUint16(21, chunkIndex, false);
      view.setUint16(23, chunkCount, false);
      new Uint8Array(buf, 25).set(payload);
      return buf;
    };
    const writesBeforeChunk = term1.writes.length;
    socket.onmessage({ data: makeChunk({ paneId: '%1', seq: 2, cols: 60, rows: 36, historyLines: 2000, historyTotal: 6951, chunkIndex: 0, chunkCount: 2, text: 'PART1-' }) });
    expect(term1.writes.length).toBe(writesBeforeChunk); // wait for all chunks
    socket.onmessage({ data: makeChunk({ paneId: '%1', seq: 2, cols: 60, rows: 36, historyLines: 2000, historyTotal: 6951, chunkIndex: 1, chunkCount: 2, text: 'PART2' }) });
    expect(term1.writes.length).toBe(writesBeforeChunk + 1);
    expect(new TextDecoder().decode(term1.writes.at(-1))).toBe('PART1-PART2');

    // Scrolling near top triggers resync({ paneId: '%1', forceSnapshot: true, historyLines: 5000 }) and bumps scrollback
    socket.sent.length = 0;
    term1.buffer.active.baseY = 2000;
    term1.scrollToLine(10);
    expect(socket.sent).toContainEqual({ type: 'resync', paneId: '%1', forceSnapshot: true, historyLines: 5000 });
    expect(term1.options.scrollback).toBe(5000);
    const pill = f.host.querySelector('.seam-pane[data-pane-id="%1"] .wb-history-pill');
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('正在加载更早历史');

    // Stagnation (server capped at 2000 due to byte budget while total is 6951) marks exhausted & exposes drawer pill
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 3, cols: 60, rows: 36, historyLines: 2000, historyTotal: 6951, text: 'capped' }) });
    term1.buffer.active.baseY = 2000;
    term1.scrollToLine(0);
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('还有 4951 行更早历史');
    pill.click();
    expect(actions).toContainEqual({ action: 'history', detail: { paneId: '%1' } });

    // Switching pane on mobile reports visiblePaneIds: [activePaneId]
    f.win.MobileUI = { isMobile: () => true };
    socket.sent.length = 0;
    session.selectPane('%2');
    expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%2' && Array.isArray(m.visiblePaneIds) && m.visiblePaneIds[0] === '%2')).toBe(true);
    f.win.MobileUI = { isMobile: () => false };

    expect(session.panes.get('%1').rail.querySelector('.pane-git-slot')).not.toBeNull();
    const slots = session.getPaneRailSlots();
    expect(slots.panes.map((p) => p.paneId)).toEqual(['%1', '%2']);
    expect(slots.panes[0].cwd).toBe('/srv/app-one');

    session.dispose();
    f.close();
  });

  it('uses unified 30px desktop pane rail for single-pane and multi-pane windows, reports pane counts, and flashes locate rim on pane switch', async () => {
    const f = fixture();
    const actions = [];
    const paneCounts = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
      onPaneCount: (count) => paneCounts.push(count),
    });
    Object.defineProperties(session.treeHost, {
      clientWidth: { configurable: true, get: () => 816 },
      clientHeight: { configurable: true, get: () => 370 },
    });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 100, windowRows: 20, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    sendLayout(socket, {
      windowCols: 100, windowRows: 20, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 100, height: 20, command: 'fish' }],
      tree: { type: 'pane', paneId: '%1', width: 100, height: 20 },
    });

    const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
    expect(pane1.classList.contains('is-chromeless')).toBe(false);
    expect(session._effectiveRailPx()).toBe(30);
    expect(paneCounts.at(-1)).toBe(1);
    expect(pane1.querySelector('.seam-rail [data-pane-action="split-h"]')).not.toBeNull();

    // Pane rail split action works without stealing xterm focus
    pane1.querySelector('.seam-rail [data-pane-action="split-h"]').click();
    expect(actions).toContainEqual({ action: 'split', detail: { paneId: '%1', direction: 'horizontal' } });

    // Multi-pane selectPane flashes .is-locate-flash on newly focused pane and reports count 2
    hydrateWindow(socket);
    const pane2 = f.host.querySelector('.seam-pane[data-pane-id="%2"]');
    expect(pane1.classList.contains('is-chromeless')).toBe(false);
    expect(pane2.classList.contains('is-chromeless')).toBe(false);
    expect(session._effectiveRailPx()).toBe(30);
    expect(paneCounts.at(-1)).toBe(2);
    session.selectPane('%2');
    expect(pane2.classList.contains('is-locate-flash')).toBe(true);

    session.dispose();
    f.close();
  });

  it('renders mobile M1 3-cell switcher bar with prev/next stepping, attention badge drawer, and split action', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const actions = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);
    session.panes.get('%2').el.classList.add('is-needs-you');
    session._renderMobilePaneBar();

    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-current-idx').textContent).toBe('1/2');
    const countBtn = session.mobilePaneBar.querySelector('.seam-mobile-pane-count');
    expect(countBtn.textContent).toBe('2');
    expect(countBtn.classList.contains('has-attention')).toBe(true);
    const drawer = session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer');
    expect(drawer.hidden).toBe(true);

    // Count toggles drawer open/closed
    countBtn.click();
    expect(drawer.hidden).toBe(false);
    countBtn.click();
    expect(drawer.hidden).toBe(true);

    // Next button steps %1 -> %2 and clears inactive attention highlight
    session.mobilePaneBar.querySelector('.seam-mobile-pane-step.is-next').click();
    expect(session.activePaneId).toBe('%2');
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-current-idx').textContent).toBe('2/2');

    // Prev button steps %2 -> %1
    session.mobilePaneBar.querySelector('.seam-mobile-pane-step.is-prev').click();
    expect(session.activePaneId).toBe('%1');

    // + split button invokes horizontal split and auto-collapses open pane drawer
    session.mobilePaneBar.querySelector('.seam-mobile-pane-count').click();
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(false);
    session.mobilePaneBar.querySelector('.seam-mobile-pane-add').click();
    expect(actions).toContainEqual({ action: 'split', detail: { direction: 'horizontal', paneId: '%1' } });
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(true);

    // Tapping outside the drawer or pressing Escape auto-collapses the pane drawer
    session.mobilePaneBar.querySelector('.seam-mobile-pane-count').click();
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(false);
    session.treeHost.dispatchEvent(new f.win.Event('pointerdown', { bubbles: true }));
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(true);

    session.mobilePaneBar.querySelector('.seam-mobile-pane-count').click();
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(false);
    f.win.document.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(true);

    // Tapping the already-active pane tab inside the drawer collapses it
    session.mobilePaneBar.querySelector('.seam-mobile-pane-count').click();
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(false);
    session.mobilePaneBar.querySelector('.seam-mobile-pane-tab[data-pane-id="%1"]').click();
    expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(true);

    session.dispose();
    f.close();
  });

  it('captures and restores terminal scrollback offset and rich tile scroll across setParked(true/false)', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    const p1 = session.panes.get('%1');
    const p2 = session.panes.get('%2');
    p1.term.buffer.active.baseY = 100;
    p1.term.buffer.active.viewportY = 65; // scrolled 35 lines above bottom
    p1.term.scrollToLine = vi.fn();

    // Turn %2 into a rich scrollable tile
    const richScroller = f.win.document.createElement('div');
    richScroller.style.overflow = 'auto';
    p2.isRich = true;
    p2.body.appendChild(richScroller);
    richScroller.scrollTop = 210;

    session.setParked(true);
    // Simulate browser resetting hidden scroll / viewport while display:none
    p1.term.buffer.active.viewportY = 100;
    richScroller.scrollTop = 0;

    session.setParked(false);
    expect(p1.term.scrollToLine).toHaveBeenCalledWith(65);
    expect(richScroller.scrollTop).toBe(210);

    session.dispose();
    f.close();
  });

  it('handles pane-exit + ready + layout (zoomed & mobile single-pane) without emitting stale pane-focus or detaching surviving pane DOM', async () => {
    for (const mode of ['zoomed', 'mobile']) {
      const f = fixture();
      if (mode === 'mobile') f.win.MobileUI = { isMobile: () => true };
      const paneChangedEvents = [];
      f.win.addEventListener('workbench-panes-changed', (e) => paneChangedEvents.push(e.detail));
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket, { activePaneId: '%2' });
      if (mode === 'zoomed') {
        socket.onmessage({ data: JSON.stringify({
          type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
          windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
        }) });
        sendLayout(socket, { zoomed: true, activePaneId: '%2' });
      }
      socket.sent.length = 0;
      paneChangedEvents.length = 0;

      // Keep track of surviving %1 element removals during 2->1 collapse
      const p1El = session.panes.get('%1').el;
      const origRemove = p1El.remove.bind(p1El);
      let p1RemovedCalls = 0;
      p1El.remove = () => { p1RemovedCalls += 1; origRemove(); };

      // Order 1: pane-exit -> ready -> layout (old server ordering)
      socket.onmessage({ data: JSON.stringify({ type: 'pane-exit', paneId: '%2', reason: 'pane_closed' }) });
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
      }) });
      // Must NOT emit pane-focus with killed %2
      expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%2')).toBe(false);

      sendLayout(socket, {
        zoomed: false,
        activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 120, height: 36, cwd: '/srv/app-one', command: 'claude' }],
        tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
      });

      expect(session.status).toBe('live');
      expect(session.activePaneId).toBe('%1');
      expect([...session.panes.keys()]).toEqual(['%1']);
      expect(p1RemovedCalls).toBe(0);
      expect(p1El.isConnected).toBe(true);
      expect(paneChangedEvents.length).toBeGreaterThanOrEqual(1);
      expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%2')).toBe(false);
      expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%1')).toBe(true);

      session.dispose();
      f.close();
    }
  });

  it('handles pane-exit -> layout -> ready ordering and maps WINDOW_NOT_FOUND / SESSION_NOT_FOUND errors to window_closed', async () => {
    const f = fixture();
    const states = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onState: (state) => states.push(state),
    });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket, { activePaneId: '%2' });
    socket.sent.length = 0;

    // Order 2: pane-exit -> layout -> ready (new server ordering)
    socket.onmessage({ data: JSON.stringify({ type: 'pane-exit', paneId: '%2', reason: 'pane_closed' }) });
    sendLayout(socket, {
      zoomed: false,
      activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 120, height: 36, cwd: '/srv/app-one', command: 'claude' }],
      tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
    });
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false,
    }) });
    expect(session.status).toBe('live');
    expect(session.activePaneId).toBe('%1');
    expect(socket.sent.some((m) => m.type === 'pane-focus' && m.paneId === '%2')).toBe(false);

    // WINDOW_NOT_FOUND error transitions to exited/window_closed instead of invalid
    socket.onmessage({ data: JSON.stringify({ type: 'error', code: 'WINDOW_NOT_FOUND', message: 'gone', retryable: false }) });
    expect(session.status).toBe('exited');
    expect(session.reason).toBe('window_closed');
    expect(states.at(-1)).toMatchObject({ status: 'exited', reason: 'window_closed' });

    session.dispose();
    f.close();
  });

  it('drops parser-generated terminal query replies while allowing live focus reports and real user input', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket, { activePaneId: '%1' });
    socket.sent.length = 0;

    const entry = session.panes.get('%1');
    const coreService = entry.term._core.coreService;
    const parserReplies = [
      '\x1b[?1;2c',
      '\x1b[>0;276;0c',
      '\x1b[0n',
      '\x1b[1;1R',
      '\x1b[?2026;2$y',
      '\x1b[8;24;80t',
      '\x1bP1$r\x1b\\',
      '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
    ];
    for (const seq of parserReplies) {
      coreService.triggerDataEvent(seq, false);
    }
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([]);

    // Focus reports are blocked during snapshot restoration and when inputAllowed is false
    entry.restoring = true;
    coreService.triggerDataEvent('\x1b[I', false);
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([]);
    entry.restoring = false;

    session.paneLeases = { '%1': { inputAllowed: false }, '%2': { inputAllowed: true } };
    coreService.triggerDataEvent('\x1b[I', false);
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([]);
    session.paneLeases = null;

    // Live, hydrated, input-allowed focus reports and real user paste of the same bytes still flow
    coreService.triggerDataEvent('\x1b[I', false);
    coreService.triggerDataEvent('\x1b[O', false);
    coreService.triggerDataEvent('\x1b[?1;2c', true);
    expect(socket.sent.filter((m) => m.type === 'input')).toEqual([
      { type: 'input', paneId: '%1', data: '\x1b[I' },
      { type: 'input', paneId: '%1', data: '\x1b[O' },
      { type: 'input', paneId: '%1', data: '\x1b[?1;2c' },
    ]);

    session.dispose();
    f.close();
  });

  it('handles 6-pane nested outer divider and 2/5/4/6 cross-junction dragging, legacy fallback, rect stepPx, pointer lifecycle, and owner guard', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);

    // Exact 6-pane layout from @0/@4 with pane-border-status top:
    // row(col(row(%1,%81),row(%67,%75)), col(%45,%72))
    const sixPanes = [
      { id: '%1', index: 0, active: true, width: 60, height: 41, command: 'fish' },
      { id: '%81', index: 1, active: false, width: 60, height: 41, command: 'fish' },
      { id: '%67', index: 2, active: false, width: 50, height: 40, command: 'fish' },
      { id: '%75', index: 3, active: false, width: 70, height: 40, command: 'fish' },
      { id: '%45', index: 4, active: false, width: 115, height: 41, command: 'fish' },
      { id: '%72', index: 5, active: false, width: 115, height: 40, command: 'fish' },
    ];
    const sixTree = {
      type: 'split', dir: 'row', width: 237, height: 84, x: 0, y: 0,
      children: [
        {
          type: 'split', dir: 'col', width: 121, height: 84, x: 0, y: 0,
          children: [
            {
              type: 'split', dir: 'row', width: 121, height: 42, x: 0, y: 0,
              children: [
                { type: 'pane', paneId: '%1', width: 60, height: 42, x: 0, y: 0 },
                { type: 'pane', paneId: '%81', width: 60, height: 42, x: 61, y: 0 },
              ],
            },
            {
              type: 'split', dir: 'row', width: 121, height: 41, x: 0, y: 43,
              children: [
                { type: 'pane', paneId: '%67', width: 50, height: 41, x: 0, y: 43 },
                { type: 'pane', paneId: '%75', width: 70, height: 41, x: 51, y: 43 },
              ],
            },
          ],
        },
        {
          type: 'split', dir: 'col', width: 115, height: 84, x: 122, y: 0,
          children: [
            { type: 'pane', paneId: '%45', width: 115, height: 42, x: 122, y: 0 },
            { type: 'pane', paneId: '%72', width: 115, height: 41, x: 122, y: 43 },
          ],
        },
      ],
    };
    sendLayout(socket, { windowCols: 237, windowRows: 84, activePaneId: '%1', panes: sixPanes, tree: sixTree });

    // 1. Legacy remote Node without resizeSplits: V_OUTER targets %45 (sign=-1), never %75
    socket.sent.length = 0;
    const outerV = f.host.querySelector('.seam-divider[data-left-pane="%75"][data-right-pane="%45"]');
    expect(outerV).toBeTruthy();
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-pane-size')).toEqual([
      { type: 'resize-pane-size', paneId: '%45', cols: 105 },
    ]);

    // 2. With resizeSplits: true, V_OUTER sends exact root split adjustment and cross junction sends 3 adjustments
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 237, windowRows: 84, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, resizeSplits: true,
    }) });
    socket.sent.length = 0;
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toEqual([
      {
        type: 'resize-splits',
        layoutSig: 'row(col(row(pane(%1),pane(%81)),row(pane(%67),pane(%75))),col(pane(%45),pane(%72)))',
        adjustments: [{ path: [], index: 0, dir: 'row', delta: 10 }],
      },
    ]);

    const crossJunction = f.host.querySelector('.seam-junction[data-junction-x="121"][data-junction-y="42"]');
    expect(crossJunction).toBeTruthy();
    expect(crossJunction.dataset.junctionKind).toBe('cross');
    socket.sent.length = 0;
    crossJunction.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, clientY: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 540, clientY: 446, bubbles: true })); // +5 cols, -3 rows
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toEqual([
      {
        type: 'resize-splits',
        layoutSig: 'row(col(row(pane(%1),pane(%81)),row(pane(%67),pane(%75))),col(pane(%45),pane(%72)))',
        adjustments: [
          { path: [], index: 0, dir: 'row', delta: 5 },
          { path: [0], index: 0, dir: 'col', delta: -3 },
          { path: [1], index: 0, dir: 'col', delta: -3 },
        ],
      },
    ]);

    // 3. Rendered getBoundingClientRect scales stepPx (12px/col instead of cell.width 8px)
    const [leftOuterBranch, rightOuterBranch] = f.host.querySelectorAll('.seam-tree-host > .seam-split.is-row > .seam-branch');
    // startLeftUnits=120, startRightUnits=115 => totalUnits=235; leftChrome=49, rightChrome=16 => freePx=235*12=2820
    leftOuterBranch.getBoundingClientRect = () => ({ width: 120 * 12 + 49, height: 800, left: 0, top: 0, right: 0, bottom: 0 });
    rightOuterBranch.getBoundingClientRect = () => ({ width: 115 * 12 + 16, height: 800, left: 0, top: 0, right: 0, bottom: 0 });
    socket.sent.length = 0;
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 560, bubbles: true })); // 60px / 12px = +5 cols
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toEqual([
      {
        type: 'resize-splits',
        layoutSig: 'row(col(row(pane(%1),pane(%81)),row(pane(%67),pane(%75))),col(pane(%45),pane(%72)))',
        adjustments: [{ path: [], index: 0, dir: 'row', delta: 5 }],
      },
    ]);
    delete leftOuterBranch.getBoundingClientRect;
    delete rightOuterBranch.getBoundingClientRect;

    // 4. lostpointercapture while connected commits pending drag; Escape & pointercancel cancel and restore flex
    socket.sent.length = 0;
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 540, bubbles: true }));
    outerV.dispatchEvent(new f.win.Event('lostpointercapture'));
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toHaveLength(1);

    // Cancel via Escape restores branch flex to layoutTree's dimensions
    sendLayout(socket, { windowCols: 237, windowRows: 84, activePaneId: '%1', panes: sixPanes, tree: sixTree });
    socket.sent.length = 0;
    const beforeLeftFlex = leftOuterBranch.style.flex;
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 580, bubbles: true }));
    expect(leftOuterBranch.style.flex).not.toBe(beforeLeftFlex);
    f.win.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toHaveLength(0);
    expect(leftOuterBranch.style.flex).toBe(beforeLeftFlex);

    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    f.win.dispatchEvent(new f.win.MouseEvent('pointermove', { clientX: 580, bubbles: true }));
    f.win.dispatchEvent(new f.win.Event('pointercancel'));
    expect(socket.sent.filter((m) => m.type === 'resize-splits')).toHaveLength(0);
    expect(leftOuterBranch.style.flex).toBe(beforeLeftFlex);

    // 5. Non-owner lease ignores drag attempts completely
    socket.onmessage({ data: JSON.stringify({
      type: 'size-lease', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 237, windowRows: 84, zoomed: false, sizeLease: 'follow-foreign', inputAllowed: true, foreignClient: true,
    }) });
    socket.sent.length = 0;
    outerV.dispatchEvent(new f.win.MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    expect(session.stage.classList.contains('is-dragging-divider')).toBe(false);
    f.win.dispatchEvent(new f.win.MouseEvent('pointerup', { button: 0, clientX: 580, bubbles: true }));
    expect(socket.sent.filter((m) => m.type === 'resize-splits' || m.type === 'resize-pane-size')).toHaveLength(0);

    session.dispose();
    f.close();
  });

  it('confirms collapsed pane close via showConfirm, preserves spatial/folded group state, and closes window on last workplane pane', async () => {
    const f = fixture();
    const actions = [];
    let confirmResult = false;
    const confirmCalls = [];
    const stageChanges = [];
    f.win.showConfirm = vi.fn(async (opts) => {
      confirmCalls.push(opts);
      return confirmResult;
    });
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      onAction: (action, detail) => actions.push({ action, detail }),
      onStageViewChange: (st, meta) => stageChanges.push({ st, meta }),
    });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 120, windowRows: 36, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
    }) });

    const threePanes = [
      { id: '%1', index: 0, active: true, width: 120, height: 36, cwd: '/app', command: 'claude' },
      { id: '%2', index: 1, active: false, width: 60, height: 36, cwd: '/app', command: 'codex' },
      { id: '%3', index: 2, active: false, width: 60, height: 36, cwd: '/app', command: 'zsh' },
    ];
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      zoomed: true,
      activePaneId: '%1',
      panes: threePanes,
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: threePanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })),
      },
    });

    // Cancel on confirm -> no close-pane action dispatched
    confirmResult = false;
    const wingClose = f.host.querySelector('.seam-wing-card[data-pane-id="%2"] [data-wing-action="close"]');
    expect(wingClose).not.toBeNull();
    wingClose.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(confirmCalls).toHaveLength(1);
    expect(actions).toEqual([]);

    // Form folded group (%2 + %3), open group context menu & delete %3 from member row -> persists pruned groups & stays cockpit
    session.stageGroups = [{
      id: 'sg-fold',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%2' }, { type: 'pane', paneId: '%3' }] },
      activePaneId: '%2',
    }];
    session.stageGroup = { type: 'pane', paneId: '%1' };
    session.activeStageGroupId = null;
    session._treeTopologyKey = '';
    session._renderTree();

    const menus = [];
    f.win.ContextMenu = { open: (spec) => menus.push(spec), installLongPress: () => () => {} };
    const rowEl = f.host.querySelector('.seam-group-member-row[data-pane-id="%3"]');
    expect(rowEl).not.toBeNull();
    rowEl.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 15, clientY: 25 }));
    expect(menus).toHaveLength(1);
    expect(menus[0].items.some((i) => i.id === 'close' && i.danger === true)).toBe(true);

    const groupCard = f.host.querySelector('.seam-wing-card.is-pane-group[data-group-id="sg-fold"]');
    groupCard.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 18, clientY: 28 }));
    expect(menus).toHaveLength(2);
    expect(menus[1].items.find((i) => i.id === 'close-group-member')?.children).toHaveLength(2);

    const rowClose = rowEl.querySelector('.seam-member-close');
    expect(rowClose).not.toBeNull();
    confirmResult = true;
    rowClose.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(actions).toEqual([{ action: 'close-pane', detail: { paneId: '%3' } }]);

    stageChanges.length = 0;
    const twoPanes = threePanes.slice(0, 2);
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      activePaneId: '%1',
      panes: twoPanes,
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: twoPanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })),
      },
    });
    expect(session.stageGroups).toEqual([]);
    expect(session.stageMode).toBe('cockpit');
    expect(stageChanges.some((c) => c.meta?.persist === true)).toBe(true);

    // _tmuxDrivenStage stays in cockpit when background pane is killed while >1 panes remain
    session._tmuxDrivenStage = true;
    session.zoomed = true;
    session.panes.set('%4', session._ensurePane({ id: '%4', index: 3, width: 60, height: 36, cwd: '/app', command: 'bash' }));
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      activePaneId: '%1',
      panes: twoPanes,
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: twoPanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: p.height })),
      },
    });
    expect(session.stageMode).toBe('cockpit');
    expect(session.zoomed).toBe(true);

    // Wing card context menu & workplane last-pane close dispatches close-window
    menus.length = 0;
    const wingCard = f.host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    wingCard.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
    expect(menus).toHaveLength(1);
    expect(menus[0].items.some((i) => i.id === 'close' && i.danger === true)).toBe(true);

    session.setStageMode('workplane');
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      activePaneId: '%1',
      panes: [twoPanes[0]],
      tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
    });
    actions.length = 0;
    confirmResult = true;
    f.host.querySelector('.seam-wp-sheet[data-pane-id="%1"] .seam-wp-close').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(actions).toEqual([{ action: 'close-window', detail: { paneId: '%1' } }]);

    session.dispose();
    f.close();
  });

  it('handles anymux-locate-pane, anymux-new-pane, and pane-git-updated events', async () => {
    const f = fixture();
    let dirtyCount = 2;
    f.win.AgentStatus = {
      getPane: (_srv, paneId) => (paneId === '%2'
        ? { agentType: 'claude', status: 'working', shortModel: 'opus', lastMessage: 'Editing CSS' }
        : null),
    };
    f.win.Blocks = {
      _paneGit: {
        get: (paneId) => (paneId === '%2' ? [{ branch: 'feat/x', dirtyCount }] : null),
      },
    };
    const actions = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage({ data: JSON.stringify({
      type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
      windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
    }) });
    sendLayout(socket, {
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      activePaneId: '%1',
      panes: [
        { id: '%1', index: 0, active: true, width: 60, height: 36, title: 'One', command: 'zsh', cwd: '/repo' },
        { id: '%2', index: 1, active: false, width: 60, height: 36, title: 'Two', command: 'claude', cwd: '/repo' },
      ],
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: [{ type: 'pane', paneId: '%1', width: 60, height: 36 }, { type: 'pane', paneId: '%2', width: 60, height: 36 }],
      },
    });
    session.setStageMode('cockpit');
    expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"] .seam-wing-meta-left')?.textContent).toContain('±2');

    // pane-git-updated refreshes card models in place
    dirtyCount = 5;
    f.win.dispatchEvent(new f.win.CustomEvent('pane-git-updated', { detail: { paneIds: ['%2'] } }));
    expect(f.host.querySelector('.seam-wing-card[data-pane-id="%2"] .seam-wing-meta-left')?.textContent).toContain('±5');

    // anymux-locate-pane flashes .is-locate-flash on the active connected pane
    f.win.dispatchEvent(new f.win.CustomEvent('anymux-locate-pane', {
      detail: { serverId: target.serverId, windowId: target.windowId, paneId: '%1' },
    }));
    expect(session.panes.get('%1').el.classList.contains('is-locate-flash')).toBe(true);

    // anymux-new-pane invokes standalone add-pane request
    f.win.dispatchEvent(new f.win.CustomEvent('anymux-new-pane', {
      detail: { serverId: target.serverId, windowId: target.windowId, options: { mode: 'standalone', kind: 'terminal' } },
    }));
    expect(actions.some((a) => a.action === 'add-pane' && a.detail?.kind === 'terminal')).toBe(true);

    session.dispose();
    f.close();
  });

  it('handles window notifications-changed and anymux:team-snapshot, avoids dead gitSlotObserver, and removes listeners on dispose', async () => {
    const f = fixture();
    let attention = [];
    f.win.NotificationPanel = { needsYou: () => attention };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      session.setStageMode('cockpit');

      // Dead per-pane chromeless gitSlot MutationObserver is not mounted when chromeless is disabled
      expect(session.panes.get('%1').gitSlotObserver).toBeNull();
      expect(session.panes.get('%2').gitSlotObserver).toBeNull();

      // notifications-changed dispatched on window updates pane attention badges
      attention = [{ paneId: '%1', state: 'waiting' }];
      f.win.dispatchEvent(new f.win.CustomEvent('notifications-changed'));
      const pane1 = session.panes.get('%1');
      expect(pane1.el.classList.contains('is-needs-you')).toBe(true);
      expect(pane1.statusBadge.hidden).toBe(false);
      expect(pane1.statusBadge.textContent).toContain('等待确认');

      // anymux:team-snapshot dispatched on window triggers spatial card refresh
      const refreshSpy = vi.spyOn(session, '_refreshSpatialCards');
      f.win.dispatchEvent(new f.win.CustomEvent('anymux:team-snapshot', { detail: {} }));
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // dispose() tears down window listeners cleanly
      const attentionSpy = vi.spyOn(session, 'syncAttention');
      session.dispose();
      refreshSpy.mockClear();
      attentionSpy.mockClear();
      f.win.dispatchEvent(new f.win.CustomEvent('notifications-changed'));
      f.win.dispatchEvent(new f.win.CustomEvent('anymux:team-snapshot', { detail: {} }));
      expect(attentionSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('clears .is-locate-flash when spatial card refresh cancels active locate flash timers', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      session.setStageMode('cockpit');

      expect(session.flashLocatePane('%1')).toBe(true);
      expect(session.panes.get('%1').el.classList.contains('is-locate-flash')).toBe(true);
      expect(session._locateFlashTimers.has('%1')).toBe(true);

      f.win.dispatchEvent(new f.win.CustomEvent('pane-git-updated', { detail: { paneIds: ['%2'] } }));
      expect(session._locateFlashTimers.size).toBe(0);
      expect(session.panes.get('%1').el.classList.contains('is-locate-flash')).toBe(false);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('scopes native geometry observer to layout ancestors and ignores unrelated toast or sidebar subtree mutations', async () => {
    const dom = new JSDOM(
      '<div class="ms-app"><aside class="ms-sidebar"><span class="sidebar-badge">0</span></aside><main class="ms-main"><div id="host"></div></main></div>'
      + '<div class="ms-popover" id="ms-server-popover" hidden></div>'
      + '<div class="ms-toast" id="ms-toast"></div>',
      { url: 'https://panel.test' },
    );
    const win = dom.window;
    const messages = [];
    win.__anymuxNativeTerminal = true;
    win.webkit = { messageHandlers: { anymuxNativeTerminal: { postMessage: (msg) => messages.push(msg) } } };
    win.ResizeObserver = class { observe() {} disconnect() {} };
    win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
    win.Auth = { wsTokenParam: () => 'token=secret' };
    win.Api = { nodeUrl: (server, path) => '/n/' + server + path };
    win.MobileUI = { isMobile: () => false };
    const host = win.document.getElementById('host');
    Object.defineProperties(host, { clientWidth: { configurable: true, value: 960 }, clientHeight: { configurable: true, value: 640 } });

    const session = new SeamWindowSession(win, { container: host, target });
    const flushMutations = () => new Promise((resolve) => win.setTimeout(resolve, 10));
    try {
      await session.ready;
      const open = messages.find((m) => m.action === 'open');
      const emitNative = (type, props = {}) => win.__anymuxNativeTerminalEvent({ id: open.id, type, ...props });
      emitNative('open');
      sendLayout({ onmessage: ({ data }) => emitNative('message', { data }) });
      await flushMutations();

      const scheduleSpy = vi.spyOn(session, '_scheduleNativeGeometry');
      scheduleSpy.mockClear();

      // Unrelated toast & deep sidebar mutations must NOT trigger geometry scheduling
      const toast = win.document.getElementById('ms-toast');
      toast.className = 'ms-toast show';
      toast.style.opacity = '1';
      toast.textContent = 'Copied';
      const badge = win.document.querySelector('.sidebar-badge');
      badge.className = 'sidebar-badge is-hot';
      badge.style.color = 'red';
      await flushMutations();
      expect(scheduleSpy).not.toHaveBeenCalled();

      // Persistent body overlay popover hidden toggle MUST schedule geometry
      const popover = win.document.getElementById('ms-server-popover');
      popover.hidden = false;
      await flushMutations();
      expect(scheduleSpy).toHaveBeenCalled();

      // Layout ancestor (.ms-app) class toggle MUST schedule geometry
      scheduleSpy.mockClear();
      win.document.querySelector('.ms-app').classList.add('sidebar-collapsed');
      await flushMutations();
      expect(scheduleSpy).toHaveBeenCalled();

      // Dynamic body popup append/remove MUST schedule geometry
      scheduleSpy.mockClear();
      const popup = win.document.createElement('div');
      popup.className = 'seam-context-menu';
      win.document.body.append(popup);
      await flushMutations();
      expect(scheduleSpy).toHaveBeenCalled();
      popup.remove();
    } finally {
      session.dispose();
      win.close();
    }
  });

  it('batches getComputedStyle reads before writes in applyDomBlockFills and removes pagehide listener on workbench dispose', () => {
    const dom = new JSDOM(
      '<!doctype html><html><head><style>.c1 { color: rgb(10, 20, 30); } .c2 { color: rgb(40, 50, 60); }</style></head>'
      + '<body><div class="xterm-rows"><div><span class="c1">████</span></div><div><span class="c2">▄▄▄</span></div></div></body></html>',
      { url: 'https://panel.test' },
    );
    const win = dom.window;
    const ops = [];
    const origGetComputedStyle = win.getComputedStyle.bind(win);
    win.getComputedStyle = (el) => {
      ops.push('read');
      return origGetComputedStyle(el);
    };
    const spans = [...win.document.querySelectorAll('.xterm-rows span')];
    for (const span of spans) {
      const origSetAttr = span.setAttribute.bind(span);
      span.setAttribute = (...args) => {
        ops.push('write');
        return origSetAttr(...args);
      };
    }
    applyDomBlockFills(win.document.body);
    const firstWrite = ops.indexOf('write');
    const lastRead = ops.lastIndexOf('read');
    expect(lastRead).toBeGreaterThanOrEqual(0);
    expect(firstWrite).toBeGreaterThan(lastRead);
    expect(spans[0].style.color).toBe('transparent');
    expect(spans[1].style.color).toBe('transparent');
    expect(spans[0].style.backgroundImage).toContain('linear-gradient');
    expect(spans[1].style.backgroundImage).toContain('linear-gradient');

    // createWorkbench registers pagehide and dispose() removes the exact handler
    const addSpy = vi.spyOn(win, 'addEventListener');
    const removeSpy = vi.spyOn(win, 'removeEventListener');
    win.Api = { nodeUrl: (server, path) => '/n/' + server + path };
    const wb = createWorkbench(win, { storageScope: 'test-dispose' });
    const added = addSpy.mock.calls.find(([event]) => event === 'pagehide');
    expect(added).toBeTruthy();
    wb.dispose();
    const removed = removeSpy.mock.calls.find(([event, fn]) => event === 'pagehide' && fn === added[1]);
    expect(removed).toBeTruthy();
    win.close();
  });

  it('focuses cancel in inline pane close-confirm, supports Arrow keys, and cancels on Escape', async () => {
    const f = fixture();
    const actions = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push([action, detail]),
    });
    try {
      await session.ready;
      hydrateWindow(f.sockets[0]);
      const paneEl = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
      const closeBtn = paneEl.querySelector('[data-pane-action="close"]');
      const confirmBox = paneEl.querySelector('.pane-confirm');
      const [confirmYes, confirmNo] = [...confirmBox.querySelectorAll('button')];

      closeBtn.click();
      expect(confirmBox.hidden).toBe(false);
      expect(paneEl.classList.contains('is-confirming')).toBe(true);
      expect(f.win.document.activeElement).toBe(confirmNo);

      // ArrowLeft toggles focus between confirmNo and confirmYes
      confirmNo.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      expect(f.win.document.activeElement).toBe(confirmYes);

      // Escape cancels confirmation and restores focus to closeBtn without closing pane
      const esc = new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      confirmYes.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);
      expect(confirmBox.hidden).toBe(true);
      expect(paneEl.classList.contains('is-confirming')).toBe(false);
      expect(f.win.document.activeElement).toBe(closeBtn);
      expect(actions).toEqual([]);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('auto-zooms mobile 9-pane windows to exact phone width, keeps zoom on selectPane, and never leaks into desktop Cockpit/Deck', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => true };
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 390 },
        clientHeight: { configurable: true, get: () => 621 },
      });
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      // Even if server stage-views.json persists 'cockpit' from desktop, mobile stays in mobile single-pane shell
      session.applyStageViewPrefs({ mode: 'cockpit' });

      // Reproduce exact @0 topology: 9 panes in 1 row where 8 panes are only 4-5 cols wide!
      const ninePanes = Array.from({ length: 9 }, (_, i) => ({
        id: `%${100 + i}`,
        index: i,
        active: i === 5,
        width: i === 0 ? 74 : 5,
        height: 18,
        command: 'agy',
      }));
      const nineTree = {
        type: 'split',
        dir: 'row',
        width: 122,
        height: 19,
        children: ninePanes.map((p) => ({ type: 'pane', paneId: p.id, width: p.width, height: 19 })),
      };
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: 19, zoomed: false, sizeLease: 'owner', inputAllowed: true,
        foreignClient: false, soloClient: true, multiClientLayout: true,
      }) });
      sendLayout(socket, { windowCols: 122, windowRows: 19, zoomed: false, activePaneId: '%105', panes: ninePanes, tree: nineTree });
      for (const t of f.terminals) {
        t._core._renderService.dimensions.css.cell = { width: 7.66, height: 17 };
      }
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%105', seq: 0, cols: 5, rows: 18, text: 'p105' }) });

      // 1. Mobile solo owner immediately sends zoom-pane(%105, true) instead of leaving %105 at 5 cols!
      expect(socket.sent.some((m) => m.type === 'zoom-pane' && m.paneId === '%105' && m.zoomed === true)).toBe(true);
      // 2. Mobile shell stays in mobile single-pane mode and NEVER enters desktop Cockpit/Deck even when zoomed=true
      expect(session._isMobileSinglePane()).toBe(true);
      expect(session.treeHost.querySelector('.seam-cockpit, .seam-deck')).toBeNull();
      expect(session.mobilePaneBar.hidden).toBe(false);

      // 3. Server confirms zoomed layout -> fit() resizes to exact phone width (~48x36), NOT narrow strip!
      socket.sent.length = 0;
      sendLayout(socket, {
        windowCols: 122, windowRows: 19, zoomed: true, activePaneId: '%105',
        panes: ninePanes.map((p) => (p.id === '%105' ? { ...p, width: 122, height: 18 } : p)),
        tree: nineTree,
      });
      await vi.advanceTimersByTimeAsync(120);
      const resizes = socket.sent.filter((m) => m.type === 'resize-window');
      expect(resizes).toHaveLength(1);
      expect(resizes[0].cols).toBeGreaterThanOrEqual(45);
      expect(resizes[0].cols).toBeLessThanOrEqual(55);

      // 4. Switching pane on mobile keeps zoom via zoom-pane (never sends select-pane which would unzoom tmux)
      socket.sent.length = 0;
      session.selectPane('%106');
      expect(socket.sent.some((m) => m.type === 'zoom-pane' && m.paneId === '%106' && m.zoomed === true)).toBe(true);
      expect(socket.sent.some((m) => m.type === 'select-pane')).toBe(false);

      session.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('skips Theme.getOpaqueTerminalTheme on plain output, isolates per-pane UTF-8 decoders, defers parked syncAttention, and reuses _tileChromeMetrics in fit()', async () => {
    const f = fixture();
    const getOpaqueSpy = vi.fn(() => ({ foreground: '#c0caf5', background: '#1a1b26' }));
    f.win.Theme = {
      getTerminalTheme: () => ({ foreground: '#c0caf5', background: '#1a1b26' }),
      getOpaqueTerminalTheme: getOpaqueSpy,
      getColorScheme: () => 'dark',
    };
    let attention = [];
    const needsYouSpy = vi.fn(() => attention);
    f.win.NotificationPanel = { needsYou: needsYouSpy };

    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');

      // Plain output must skip Theme.getOpaqueTerminalTheme completely.
      getOpaqueSpy.mockClear();
      socket.sent.length = 0;
      session._observeLivePaneOutput(p1, new TextEncoder().encode('plain terminal output without osc\r\n'));
      expect(getOpaqueSpy).not.toHaveBeenCalled();
      expect(socket.sent).toEqual([]);

      // OSC 11;? query hits Theme.getOpaqueTerminalTheme and replies with the terminal background.
      session._observeLivePaneOutput(p1, new TextEncoder().encode('\x1b]11;?\x07'));
      expect(getOpaqueSpy).toHaveBeenCalledTimes(1);
      expect(socket.sent.some((m) => m.type === 'input' && m.paneId === '%1' && m.data.includes('\x1b]11;rgb:1a1a/1b1b/2626'))).toBe(true);

      // Interleaved split UTF-8 CJK sequences across %1 and %2 must never corrupt each other,
      // and a snapshot on %2 must not flush %1's pending streaming bytes.
      const scanned1 = [];
      const scanned2 = [];
      p1.kittyTracker = { scan: (t) => scanned1.push(t), adoptSnapshot: vi.fn(), resetForSnapshot: vi.fn(), flags: 0, snapshot: () => ({ flags: 0, modifyOtherKeys: 0 }) };
      p2.kittyTracker = { scan: (t) => scanned2.push(t), adoptSnapshot: vi.fn(), resetForSnapshot: vi.fn(), flags: 0, snapshot: () => ({ flags: 0, modifyOtherKeys: 0 }) };
      const cjk1 = new TextEncoder().encode('你好'); // 6 bytes
      const cjk2 = new TextEncoder().encode('世界'); // 6 bytes
      session._observeLivePaneOutput(p1, cjk1.slice(0, 2)); // incomplete lead of '你'
      session._observeLivePaneOutput(p2, cjk2.slice(0, 2)); // incomplete lead of '世'
      // Snapshot on %2 must decode with its own one-shot decoder without corrupting %1.
      session._applySnapshotFrame(p2, { seq: 10, cols: 60, rows: 36, historyLines: 0, historyTotal: 0, data: new TextEncoder().encode('snap') }, session.epoch);
      session._observeLivePaneOutput(p1, cjk1.slice(2));
      expect(scanned1.join('')).toBe('你好');
      expect(p1._utf8Decoder).not.toBe(p2._utf8Decoder);

      // syncAttention() skips parked sessions and refreshes on setParked(false).
      needsYouSpy.mockClear();
      session.setParked(true);
      attention = [{ paneId: '%1', state: 'waiting' }];
      f.win.dispatchEvent(new f.win.CustomEvent('notifications-changed'));
      expect(needsYouSpy).not.toHaveBeenCalled();
      expect(p1.el.classList.contains('is-needs-you')).toBe(false);

      session.setParked(false);
      expect(needsYouSpy).toHaveBeenCalled();
      expect(p1.el.classList.contains('is-needs-you')).toBe(true);

      // fit() calls _tileChromeMetrics() at most once per frame even when checking compressible padding.
      const chromeSpy = vi.spyOn(session, '_tileChromeMetrics');
      session._settledViewportEnv = null;
      session.fit();
      expect(chromeSpy.mock.calls.length).toBeLessThanOrEqual(1);

      // Unnamed panes use 1-based fallback titles matching the 1-based badge.
      session._updatePaneMeta(p1, { id: '%1', index: 0, title: '', command: '', label: null });
      expect(p1.num.textContent).toBe('1');
      expect(p1.titleEl.textContent).toBe('窗格 1');

      // _renderLeaseBar() and onEdgeOpenChange() schedule native geometry sync when nativeTerminal is active.
      const geoSpy = vi.spyOn(session, '_scheduleNativeGeometry');
      session.nativeTerminal = { sync: vi.fn() };
      geoSpy.mockClear();
      session.sizeLease = 'observer';
      session._leaseCollapsed = false;
      session._renderLeaseBar();
      expect(geoSpy).toHaveBeenCalledTimes(1);
      session._leaseCollapsed = true;
      session._renderLeaseBar();
      expect(geoSpy).toHaveBeenCalledTimes(2);
      session.sizeLease = 'owner';
      session.foreignClient = false;
      session.sizeOverridden = false;
      session._renderLeaseBar();
      expect(geoSpy).toHaveBeenCalledTimes(3);
      const spatialOpts = session._buildSpatialRenderOpts({ targetEntry: p1, getStatus: () => 'idle' });
      spatialOpts.onEdgeOpenChange(true);
      expect(session._edgeDrawerOpen).toBe(true);
      expect(geoSpy).toHaveBeenCalledTimes(4);
      session.nativeTerminal = null;
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('reports viewport-demand in multi-client mode, surfaces narrow-pane takeover prompt on mobile, and tracks alt-screen cursor vertically', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => true };
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 390 },
        clientHeight: { configurable: true, get: () => 621 },
      });
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();

      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: 19, zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
        paneLeases: { '%1': { owner: false, inputAllowed: false, driverDevice: 'desktop' }, '%2': { owner: true, inputAllowed: true } },
      }) });
      sendLayout(socket, {
        windowCols: 122,
        windowRows: 19,
        zoomed: false,
        activePaneId: '%2',
        panes: [
          { id: '%1', index: 0, active: false, width: 112, height: 18, command: 'zsh' },
          { id: '%2', index: 1, active: true, width: 9, height: 18, command: 'agy' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 122, height: 19,
          children: [
            { type: 'pane', paneId: '%1', width: 112, height: 19 },
            { type: 'pane', paneId: '%2', width: 9, height: 19 },
          ],
        },
      });
      for (const t of f.terminals) {
        t._core._renderService.dimensions.css.cell = { width: 7.66, height: 17 };
      }
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 9, rows: 18, text: 'narrow' }) });
      await vi.advanceTimersByTimeAsync(120);

      // 1. Mobile reports viewport-demand even while follow-peer
      const demands = socket.sent.filter((m) => m.type === 'viewport-demand');
      expect(demands.length).toBeGreaterThan(0);
      expect(demands.at(-1)).toMatchObject({ mode: 'mobile', panes: [{ paneId: '%2' }] });
      expect(demands.at(-1).panes[0].cols).toBeGreaterThanOrEqual(45);

      // 2. Narrow follow-peer pane displays explicit warning and '适配手机尺寸' takeover button
      expect(session.leaseBar.hidden).toBe(false);
      expect(session.leaseBar.textContent).toContain('窗格过窄 9×18');
      const fitBtn = session.leaseBar.querySelector('button');
      expect(fitBtn?.textContent).toBe('适配手机尺寸');
      socket.sent.length = 0;
      fitBtn.click();
      expect(socket.sent.some((m) => m.type === 'takeover' && m.paneId === '%2' && m.claimSize === true)).toBe(true);

      // 2b. Once mobile takes over size (or even with foreignClient on mobile), no '恢复跟随' pill lingers
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 49, windowRows: 35, zoomed: true, sizeLease: 'owner', sizeOverridden: true, inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
        paneLeases: { '%1': { owner: false, inputAllowed: false, driverDevice: 'desktop' }, '%2': { owner: true, inputAllowed: true } },
      }) });
      expect(session.leaseBar.hidden).toBe(true);
      expect(session.leaseBar.textContent).not.toContain('恢复跟随');
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 49, windowRows: 35, zoomed: true, sizeLease: 'owner', sizeOverridden: true, inputAllowed: true,
        foreignClient: true, soloClient: false, multiClientLayout: true,
        paneLeases: { '%1': { owner: false, inputAllowed: false, driverDevice: 'desktop' }, '%2': { owner: true, inputAllowed: true } },
      }) });
      expect(session.leaseBar.hidden).toBe(true);

      // 2c. When multiClientLayout already sized mobile's active follow-peer pane to match its viewport, hide redundant '适配尺寸' pill
      const targetGrid = session._measureMobileTargetGrid(session.panes.get('%2'));
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: Math.max(targetGrid.rows, 35), zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
        paneLeases: { '%1': { owner: false, inputAllowed: false, driverDevice: 'desktop' }, '%2': { owner: true, inputAllowed: true } },
      }) });
      sendLayout(socket, {
        windowCols: 122,
        windowRows: Math.max(targetGrid.rows, 35),
        zoomed: false,
        activePaneId: '%2',
        panes: [
          { id: '%1', index: 0, active: false, width: 122 - targetGrid.cols - 1, height: targetGrid.rows, command: 'zsh' },
          { id: '%2', index: 1, active: true, width: targetGrid.cols, height: targetGrid.rows, command: 'agy' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 122, height: targetGrid.rows,
          children: [
            { type: 'pane', paneId: '%1', width: 122 - targetGrid.cols - 1, height: targetGrid.rows },
            { type: 'pane', paneId: '%2', width: targetGrid.cols, height: targetGrid.rows },
          ],
        },
      });
      expect(session.leaseBar.hidden).toBe(true);

      // 3. Alt-screen vertical overflow translates Y so cursor row stays visible
      const pane2 = session.panes.get('%2');
      Object.defineProperties(pane2.body, {
        clientWidth: { configurable: true, get: () => 390 },
        clientHeight: { configurable: true, get: () => 300 },
      });
      pane2.meta.width = 48;
      pane2.meta.height = 60;
      pane2.term.cols = 48;
      pane2.term.rows = 60;
      pane2.term.buffer = { active: { type: 'alternate', cursorY: 55 } };
      session._syncMobileViewportTransform(pane2);
      expect(pane2.panY).toBeLessThan(0);

      // 4. Desktop Cockpit (!soloClient) with multiClientLayout reports spatial viewport-demand instead of raw tiled resize-window
      session.dispose();
      f.win.MobileUI = { isMobile: () => false };
      const desktop = new SeamWindowSession(f.win, { container: f.host, target });
      desktop.applyStageViewPrefs({ mode: 'cockpit' });
      Object.defineProperties(desktop.treeHost, {
        clientWidth: { configurable: true, get: () => 1400 },
        clientHeight: { configurable: true, get: () => 900 },
      });
      await desktop.ready;
      const dSocket = f.sockets.at(-1);
      dSocket.readyState = 1;
      dSocket.onopen?.();
      dSocket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: 19, zoomed: false, sizeLease: 'owner', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
      }) });
      sendLayout(dSocket, {
        windowCols: 122, windowRows: 19, zoomed: false, activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 112, height: 18, command: 'zsh' },
          { id: '%2', index: 1, active: false, width: 9, height: 18, command: 'agy' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 122, height: 19,
          children: [
            { type: 'pane', paneId: '%1', width: 112, height: 19 },
            { type: 'pane', paneId: '%2', width: 9, height: 19 },
          ],
        },
      });
      for (const t of f.terminals) {
        t._core._renderService.dimensions.css.cell = { width: 8, height: 16 };
      }
      const p1 = desktop.panes.get('%1');
      Object.defineProperties(p1.body, {
        clientWidth: { configurable: true, get: () => 1040 },
        clientHeight: { configurable: true, get: () => 800 },
      });
      dSocket.sent.length = 0;
      dSocket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 112, rows: 18, text: 'desktop-p1' }) });
      desktop.fit();
      await vi.advanceTimersByTimeAsync(150);
      expect(dSocket.sent.filter((m) => m.type === 'resize-window')).toHaveLength(0);
      expect(dSocket.sent.some((m) => m.type === 'viewport-demand' && m.mode === 'spatial' && m.panes?.[0]?.paneId === '%1')).toBe(true);

      // 5. Desktop peer size takeover (sizeOverridden without foreignClient) also hides '恢复跟随' pill
      dSocket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: 19, zoomed: false, sizeLease: 'owner', sizeOverridden: true, inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
      }) });
      expect(desktop.leaseBar.hidden).toBe(true);

      desktop.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('uses non-blocking per-pane takeover overlays on multi-pane windows and lets desktop follow-peer claim free panes via select-pane', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => false };
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      session.applyStageViewPrefs({ mode: 'cockpit' });
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 1400 },
        clientHeight: { configurable: true, get: () => 900 },
      });
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();

      // Chrome lands on %1 which is owned by Swift, while %2 is free (unclaimed)
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 160, windowRows: 48, zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true, paneLevelLease: true,
        paneLeases: {
          '%1': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
          '%2': { owner: true, inputAllowed: true, claimed: false },
        },
      }) });
      sendLayout(socket, {
        windowCols: 160, windowRows: 48, zoomed: false, activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 80, height: 48, command: 'zsh' },
          { id: '%2', index: 1, active: false, width: 79, height: 48, command: 'claude' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 160, height: 48,
          children: [
            { type: 'pane', paneId: '%1', width: 80, height: 48 },
            { type: 'pane', paneId: '%2', width: 79, height: 48 },
          ],
        },
      });
      for (const t of f.terminals) {
        t._core._renderService.dimensions.css.cell = { width: 8, height: 16 };
      }
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 0, cols: 80, rows: 48, text: 'p1' }) });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 79, rows: 48, text: 'p2' }) });

      // 1. Full-window leaseBar stays hidden (no redundant chip over per-pane card) while %1 shows per-pane card
      expect(session.leaseBar.hidden).toBe(true);
      const pane1 = session.panes.get('%1');
      const pane2 = session.panes.get('%2');
      expect(pane1.takeoverEl.hidden).toBe(false);
      expect(pane1.takeoverEl.textContent).toContain('接管此窗格');
      expect(pane2.takeoverEl.hidden).toBe(true);

      // 2. Even if all panes are temporarily owned by peers (sizeLease: 'observer') while active, multi-pane never blocks wing switching
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 160, windowRows: 48, zoomed: false, sizeLease: 'observer', inputAllowed: false,
        foreignClient: false, soloClient: false, multiClientLayout: true, paneLevelLease: true,
        paneLeases: {
          '%1': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
          '%2': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'mobile' },
        },
      }) });
      expect(session.leaseBar.hidden).toBe(true);
      expect(pane1.takeoverEl.hidden).toBe(false);
      expect(pane2.takeoverEl.hidden).toBe(false);

      // 3. Clicking '接管此窗格' on %1 sends single-pane takeover({ paneId: '%1' })
      socket.sent.length = 0;
      const takeBtn = pane1.takeoverEl.querySelector('.seam-lease-btn.is-primary');
      takeBtn.click();
      expect(socket.sent.some((m) => m.type === 'takeover' && m.paneId === '%1' && !m.claimSize)).toBe(true);

      // 4. Switching to free pane %2 sends select-pane + viewport-demand even as desktop follow-peer
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 160, windowRows: 48, zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true, paneLevelLease: true,
        paneLeases: {
          '%1': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
          '%2': { owner: true, inputAllowed: true, claimed: false },
        },
      }) });
      socket.sent.length = 0;
      session.selectPane('%2');
      await vi.advanceTimersByTimeAsync(150);
      expect(socket.sent.some((m) => m.type === 'select-pane' && m.paneId === '%2')).toBe(true);
      expect(socket.sent.some((m) => m.type === 'viewport-demand' && m.mode === 'spatial' && m.panes?.[0]?.paneId === '%2')).toBe(true);

      session.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('supports mobile two-finger pinch-out and pinch-in font reflow, blocks native browser zoom, and handles multi-client modes', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => true };
      const session = new SeamWindowSession(f.win, { container: f.host, target, fontSize: 14 });
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      sendLayout(socket, {
        windowCols: 46, windowRows: 36, zoomed: false, activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 46, height: 36, command: 'zsh' }],
        tree: { type: 'pane', paneId: '%1', width: 46, height: 36 },
      });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', seq: 1, cols: 46, rows: 36, text: 'mobile ready' }) });
      const entry1 = session.panes.get('%1');
      const body1 = entry1.body;
      const term1 = entry1.term;
      term1._core._renderService.dimensions.css.cell = { width: 8, height: 16 };
      Object.defineProperty(session.treeHost, 'clientWidth', { configurable: true, value: 390 });
      Object.defineProperty(session.treeHost, 'clientHeight', { configurable: true, value: 700 });
      Object.defineProperty(body1, 'clientWidth', { configurable: true, value: 390 });
      Object.defineProperty(body1, 'clientHeight', { configurable: true, value: 640 });

      const dispatchTouch = (type, touches) => {
        const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        body1.dispatchEvent(ev);
        return ev;
      };

      // 1. Two-finger touchstart & Safari gesture events call preventDefault so browser native zoom cannot hijack pinch
      const gs = new f.win.Event('gesturestart', { bubbles: true, cancelable: true });
      body1.dispatchEvent(gs);
      expect(gs.defaultPrevented).toBe(true);
      const gc = new f.win.Event('gesturechange', { bubbles: true, cancelable: true });
      body1.dispatchEvent(gc);
      expect(gc.defaultPrevented).toBe(true);

      // 2. Pinch OUT grows font size (14 -> 21) and resets preview transform after lift
      const startOut = dispatchTouch('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      expect(startOut.defaultPrevented).toBe(true);
      const moveOut = dispatchTouch('touchmove', [{ clientX: 75, clientY: 200 }, { clientX: 225, clientY: 200 }]);
      expect(moveOut.defaultPrevented).toBe(true);
      expect(entry1.userScale).toBeCloseTo(1.5, 3);
      expect(term1.element.style.transform).toContain('scale(');
      dispatchTouch('touchend', [{ clientX: 75, clientY: 200 }]);
      dispatchTouch('touchend', []);
      expect(session.fontSize).toBe(21);
      expect(term1.options.fontSize).toBe(21);
      expect(entry1.userScale).toBe(1);
      expect(entry1._pinchReflowActive).toBe(false);

      // 3. Pinch IN shrinks font size (21 -> 13) with live <1x scale preview before release
      dispatchTouch('touchstart', [{ clientX: 50, clientY: 200 }, { clientX: 250, clientY: 200 }]);
      dispatchTouch('touchmove', [{ clientX: 90, clientY: 200 }, { clientX: 210, clientY: 200 }]);
      expect(entry1.userScale).toBeCloseTo(0.6, 3);
      expect(term1.element.style.transform).toContain('scale(0.6000)');
      dispatchTouch('touchend', [{ clientX: 90, clientY: 200 }]);
      dispatchTouch('touchend', []);
      expect(session.fontSize).toBe(13);
      expect(term1.options.fontSize).toBe(13);
      expect(entry1.userScale).toBe(1);

      // 4. Tiny pinch below threshold snaps preview back to 1 without changing font size
      dispatchTouch('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      dispatchTouch('touchmove', [{ clientX: 99, clientY: 200 }, { clientX: 201, clientY: 200 }]);
      expect(entry1.userScale).toBeCloseTo(1.02, 3);
      dispatchTouch('touchend', [{ clientX: 99, clientY: 200 }]);
      dispatchTouch('touchend', []);
      expect(session.fontSize).toBe(13);
      expect(entry1.userScale).toBe(1);

      // 5. touchcancel mid-pinch resets reflow preview cleanly
      dispatchTouch('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      dispatchTouch('touchmove', [{ clientX: 105, clientY: 200 }, { clientX: 195, clientY: 200 }]);
      expect(entry1.userScale).toBeLessThan(1);
      dispatchTouch('touchcancel', []);
      expect(session.fontSize).toBe(13);
      expect(entry1.userScale).toBe(1);
      expect(entry1._pinchReflowActive).toBe(false);

      // 6. Multi-client follow-peer on independently sized mobile pane reflows font size & sends viewport-demand
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 160, windowRows: 48, zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true, paneLevelLease: true,
        paneLeases: {
          '%1': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
          '%2': { owner: true, inputAllowed: true, claimed: true, driverDevice: 'mobile' },
        },
      }) });
      sendLayout(socket, {
        windowCols: 160, windowRows: 48, zoomed: false, activePaneId: '%2',
        panes: [
          { id: '%1', index: 0, active: false, width: 112, height: 48, command: 'zsh' },
          { id: '%2', index: 1, active: true, width: 47, height: 42, command: 'claude' },
        ],
      });
      const entry2 = session.panes.get('%2');
      const body2 = entry2.body;
      entry2.term._core._renderService.dimensions.css.cell = { width: 8, height: 16 };
      Object.defineProperty(body2, 'clientWidth', { configurable: true, value: 390 });
      Object.defineProperty(body2, 'clientHeight', { configurable: true, value: 640 });
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%2', seq: 0, cols: 47, rows: 42, text: 'mobile pane' }) });
      session.selectPane('%2');
      await vi.advanceTimersByTimeAsync(100);
      socket.sent.length = 0;

      const dispatchTouch2 = (type, touches) => {
        const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        body2.dispatchEvent(ev);
        return ev;
      };
      dispatchTouch2('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      dispatchTouch2('touchmove', [{ clientX: 70, clientY: 200 }, { clientX: 230, clientY: 200 }]);
      dispatchTouch2('touchend', [{ clientX: 70, clientY: 200 }]);
      dispatchTouch2('touchend', []);
      expect(session.fontSize).toBe(21);
      entry2.term._core._renderService.dimensions.css.cell = { width: 12, height: 24 };
      session.fit();
      await vi.advanceTimersByTimeAsync(100);
      expect(socket.sent.some((m) => m.type === 'viewport-demand' && m.mode === 'mobile' && m.panes?.[0]?.paneId === '%2')).toBe(true);

      // 7. Follow-foreign / wide desktop-sized pane (fitScale < 1) uses visual zoom [1, 3] instead of reflowing fontSize
      const fontBeforeVisual = session.fontSize;
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 160, windowRows: 48, zoomed: false, sizeLease: 'follow-foreign', inputAllowed: true,
        foreignClient: true, soloClient: false, multiClientLayout: true, paneLevelLease: true,
      }) });
      entry2.fitScale = 0.5;
      dispatchTouch2('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      dispatchTouch2('touchmove', [{ clientX: 50, clientY: 200 }, { clientX: 250, clientY: 200 }]);
      dispatchTouch2('touchend', [{ clientX: 50, clientY: 200 }]);
      dispatchTouch2('touchend', []);
      expect(session.fontSize).toBe(fontBeforeVisual);
      expect(entry2.userScale).toBeCloseTo(2, 3);
      // Pinching back in collapses visual zoom cleanly to 1
      dispatchTouch2('touchstart', [{ clientX: 50, clientY: 200 }, { clientX: 250, clientY: 200 }]);
      dispatchTouch2('touchmove', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
      dispatchTouch2('touchend', [{ clientX: 100, clientY: 200 }]);
      dispatchTouch2('touchend', []);
      expect(entry2.userScale).toBe(1);

      // 8. CSS disables browser pan/pinch-zoom on mobile non-rich terminal pane bodies
      const css = readFileSync(new URL('../../plugins/workbench/client/css/workbench.css', import.meta.url), 'utf8');
      expect(css).toMatch(/\.wb-mobile \.seam-pane:not\(\.is-rich\) \.pane-body[\s\S]*?touch-action:\s*none;/);

      session.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('opens mobile keyboard only on agent/shell input-zone taps and never reopens it on swipe after dismissal', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);
    sendLayout(socket, {
      windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 48, height: 24, command: 'agy' }],
      tree: { type: 'pane', paneId: '%1', width: 48, height: 24 },
    });
    const entry1 = session.panes.get('%1');
    const body1 = entry1.body;
    const term1 = entry1.term;

    // Populate a realistic Antigravity (agy) screen with output at rows 0..19 and input box at rows 20..22
    const rows = Array.from({ length: 24 }, (_, i) => `Agent output line ${i}`);
    rows[20] = '─'.repeat(48);
    rows[21] = '> fix mobile ime';
    rows[22] = '─'.repeat(48);
    rows[23] = '? for shortcuts   auto · Orchestrator · Gemini 4 Neon';
    term1.cols = 48;
    term1.rows = 24;
    term1._core.coreService = { isCursorHidden: true };
    term1.buffer.active = {
      type: 'normal',
      baseY: 0,
      viewportY: 0,
      cursorY: 23,
      getLine: (absRow) => {
        const text = rows[absRow] || '';
        return {
          translateToString: () => text,
          getCell: (c) => ({
            getChars: () => text[c] || ' ',
            getWidth: () => 1,
            isBgDefault: () => true,
            getBgColorMode: () => 0,
            getBgColor: () => 0,
            isInverse: () => false,
          }),
        };
      },
    };
    const screenEl = term1.element.querySelector('.xterm-screen') || term1.element;
    screenEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 480 }); // 20px per row

    let focusCount = 0;
    let blurCount = 0;
    const origFocus = term1.focus.bind(term1);
    const origBlur = term1.textarea.blur.bind(term1.textarea);
    term1.focus = () => { focusCount += 1; origFocus(); };
    term1.textarea.blur = () => { blurCount += 1; origBlur(); };

    const dispatchTouch = (type, touches) => {
      const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: touches });
      body1.dispatchEvent(ev);
      return ev;
    };

    // Initially locked with inputmode="none" on mobile
    expect(term1.textarea.getAttribute('inputmode')).toBe('none');

    // 1. Tap on agent output (row 4, y=85) -> does NOT open keyboard
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 85 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(0);
    expect(term1.textarea.getAttribute('inputmode')).toBe('none');

    // 2. Tap inside agy input box (row 21, y=425) -> clears inputmode & focuses textarea
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 425 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(1);
    expect(term1.textarea.getAttribute('inputmode')).toBeNull();
    expect(f.win.document.activeElement).toBe(term1.textarea);

    // 3. Simulate Android keyboard dismissal where activeElement stays on textarea while mobile-keyboard-open is false
    f.win.document.documentElement.classList.remove('mobile-keyboard-open');
    focusCount = 0;
    blurCount = 0;

    // Swiping vertically (even starting inside the input box!) blurs stale focus, restores inputmode="none", and never refocuses
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 425 }]);
    dispatchTouch('touchmove', [{ clientX: 120, clientY: 360 }]);
    dispatchTouch('touchmove', [{ clientX: 120, clientY: 280 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(0);
    expect(blurCount).toBeGreaterThanOrEqual(1);
    expect(term1.textarea.getAttribute('inputmode')).toBe('none');
    expect(f.win.document.activeElement).not.toBe(term1.textarea);

    // 4. Subsequent swipe also never triggers keyboard
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 300 }]);
    dispatchTouch('touchmove', [{ clientX: 120, clientY: 220 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(0);
    expect(term1.textarea.getAttribute('inputmode')).toBe('none');

    // 5. Tapping outside input box while keyboard is open cleanly dismisses keyboard
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 425 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(1);
    f.win.document.documentElement.classList.add('mobile-keyboard-open');
    dispatchTouch('touchstart', [{ clientX: 120, clientY: 85 }]);
    dispatchTouch('touchend', []);
    expect(term1.textarea.getAttribute('inputmode')).toBe('none');
    expect(f.win.document.activeElement).not.toBe(term1.textarea);

    // 6. Tapping a mouse-tracking TUI outside input box forwards SGR click without opening keyboard
    f.win.document.documentElement.classList.remove('mobile-keyboard-open');
    focusCount = 0;
    term1.modes = { mouseTrackingMode: 'vt200' };
    socket.sent.length = 0;
    dispatchTouch('touchstart', [{ clientX: 44, clientY: 85 }]);
    dispatchTouch('touchend', []);
    expect(focusCount).toBe(0);
    expect(socket.sent.some((m) => m.type === 'input' && m.data === '\x1b[<0;6;5M\x1b[<0;6;5m')).toBe(true);

    session.dispose();
    f.close();
  });

  it('switches panes on mobile horizontal swipe with live preview, wrap-around, flick, zoom-pan priority, and rich pane support', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => true };
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      await session.ready;
      const socket = f.sockets[0];
      hydrateWindow(socket);
      sendLayout(socket, {
        windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 48, height: 24, command: 'fish' },
          { id: '%2', index: 1, active: false, width: 48, height: 24, command: 'codex' },
          { id: '%3', index: 2, active: false, width: 48, height: 24, command: 'agy', kind: 'notes', payload: JSON.stringify({ text: 'hello' }) },
        ],
        tree: {
          type: 'split', dir: 'row', width: 48, height: 24,
          children: [
            { type: 'pane', paneId: '%1', width: 16, height: 24 },
            { type: 'pane', paneId: '%2', width: 16, height: 24 },
            { type: 'pane', paneId: '%3', width: 16, height: 24 },
          ],
        },
      });

      const swipe = (el, fromX, toX, { fromY = 200, toY = 202, durationMs = 180, cancel = false } = {}) => {
        const send = (type, touches) => {
          const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'touches', { value: touches });
          el.dispatchEvent(ev);
          return ev;
        };
        send('touchstart', [{ clientX: fromX, clientY: fromY }]);
        vi.advanceTimersByTime(Math.floor(durationMs / 2));
        const midX = Math.round((fromX + toX) / 2);
        const midY = Math.round((fromY + toY) / 2);
        const mv1 = send('touchmove', [{ clientX: midX, clientY: midY }]);
        vi.advanceTimersByTime(Math.ceil(durationMs / 2));
        const mv2 = send('touchmove', [{ clientX: toX, clientY: toY }]);
        const midTransform = el.closest('.seam-pane')?.style?.transform || '';
        send(cancel ? 'touchcancel' : 'touchend', []);
        return { mv1, mv2, midTransform };
      };

      const p1 = session.panes.get('%1');
      const p2 = session.panes.get('%2');
      const p3 = session.panes.get('%3');
      for (const p of [p1, p2]) {
        Object.defineProperty(p.body, 'clientWidth', { configurable: true, get: () => 400 });
      }

      // 1. Swipe left on %1 previews horizontal shift, closes pane drawer, and advances to %2
      session.mobilePaneBar.querySelector('.seam-mobile-pane-count').click();
      expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(false);
      const leftRes = swipe(p1.body, 260, 170, { durationMs: 200 });
      expect(leftRes.mv2.defaultPrevented).toBe(true);
      expect(leftRes.midTransform).toContain('translate3d(-');
      expect(session.activePaneId).toBe('%2');
      expect(p1.el.style.transform).toBe('');
      expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-drawer').hidden).toBe(true);
      expect(session.mobilePaneBar.querySelector('.seam-mobile-pane-current-idx').textContent).toBe('2/3');

      // 2. Fast left flick (dx = -42 in 70ms) on %2 advances to rich pane %3
      swipe(p2.body, 220, 178, { durationMs: 70 });
      expect(session.activePaneId).toBe('%3');

      // 3. Swipe left on rich pane %3 wraps around to %1, unless target is a horizontally scrollable ancestor
      const scroller = f.win.document.createElement('div');
      Object.defineProperties(scroller, {
        scrollWidth: { configurable: true, value: 800 },
        clientWidth: { configurable: true, value: 300 },
        scrollLeft: { configurable: true, writable: true, value: 0 },
      });
      p3.body.append(scroller);
      swipe(scroller, 260, 160, { durationMs: 180 });
      expect(session.activePaneId).toBe('%3'); // inner horizontal scroll wins

      scroller.remove();
      swipe(p3.body, 260, 160, { durationMs: 180 });
      expect(session.activePaneId).toBe('%1');

      // 4. Swipe right on %1 wraps backward to %3, then swipe right on %3 returns to %2
      swipe(p1.body, 140, 230, { durationMs: 180 });
      expect(session.activePaneId).toBe('%3');
      swipe(p3.body, 140, 230, { durationMs: 180 });
      expect(session.activePaneId).toBe('%2');

      // 5. Short slow drag or touchcancel springs back / resets without switching pane
      swipe(p2.body, 220, 190, { durationMs: 280 });
      expect(session.activePaneId).toBe('%2');
      expect(p2.el.style.transform).toBe('');

      swipe(p2.body, 260, 160, { durationMs: 180, cancel: true });
      expect(session.activePaneId).toBe('%2');
      expect(p2.el.style.transform).toBe('');

      // 6. Visually zoomed pane with horizontal overflow pans first; at left edge (panX=0), swiping right switches pane
      p2.userScale = 2;
      p2.fitScale = 1;
      p2.panX = 0;
      p2.term.cols = 60;
      swipe(p2.body, 260, 160, { durationMs: 180 });
      expect(session.activePaneId).toBe('%2');
      expect(p2.panX).toBeLessThan(0);

      p2.panX = 0;
      swipe(p2.body, 140, 240, { durationMs: 180 });
      expect(session.activePaneId).toBe('%1');

      // 7. Single-pane window does not enter swipe preview or throw
      sendLayout(socket, {
        windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 48, height: 24, command: 'fish' }],
        tree: { type: 'pane', paneId: '%1', width: 48, height: 24 },
      });
      const singleRes = swipe(p1.body, 260, 160, { durationMs: 180 });
      expect(singleRes.midTransform).toBe('');
      expect(session.activePaneId).toBe('%1');

      session.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('activates plain-text file paths and OSC 8 file links on mobile tap (including scrollback and observer mode) without breaking input-zone taps', async () => {
    const f = fixture();
    f.win.MobileUI = { isMobile: () => true };
    const hitCalls = [];
    const activated = [];
    const openedUrls = [];
    f.win.open = (...args) => openedUrls.push(args);
    f.win.LinkDetect = {
      parseHyperlink: (uri) => {
        if (uri === 'file:///srv/app-one/input-zone.js#L11-L355') {
          return { kind: 'file', text: '/srv/app-one/input-zone.js', href: null, lineRef: 11, fragment: null };
        }
        if (/^https?:\/\//i.test(uri)) return { kind: 'web', text: uri, href: uri, lineRef: null };
        return null;
      },
    };
    f.win.FilePreview = {
      hitTest: (lineText, col, term, viewportRow) => {
        hitCalls.push({ lineText, col, viewportRow });
        if (lineText.includes('plugins/demo.js:42')) {
          return { kind: 'file', text: 'plugins/demo.js', lineRef: 42 };
        }
        if (lineText.includes('~/projects/repo')) {
          return { kind: 'file', text: '~/projects/repo', lineRef: null };
        }
        return null;
      },
      activateHit: (hit, paneId, source) => {
        activated.push({ hit, paneId, source });
      },
    };

    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    hydrateWindow(socket);
    sendLayout(socket, {
      windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 48, height: 24, command: 'agy' }],
      tree: { type: 'pane', paneId: '%1', width: 48, height: 24 },
    });

    const entry1 = session.panes.get('%1');
    const body1 = entry1.body;
    const term1 = entry1.term;
    const baseY = 50;
    const rows = Array.from({ length: 24 }, (_, i) => `Agent output line ${i}`);
    rows[3] = 'See plugins/demo.js:42 for details';
    rows[5] = 'Open input-zone.js here';
    rows[20] = '─'.repeat(48);
    rows[21] = '> edit plugins/demo.js:42';
    rows[22] = '─'.repeat(48);
    rows[23] = '● READY [AUTO] ╱ Orchestrator (Neon) ╱ repo';
    term1.cols = 48;
    term1.rows = 24;
    term1._core = {
      coreService: { isCursorHidden: false },
      _oscLinkService: {
        getLinkData: (id) => (id === 7 ? { uri: 'file:///srv/app-one/input-zone.js#L11-L355' } : null),
      },
    };
    term1.buffer.active = {
      type: 'normal',
      baseY,
      viewportY: baseY,
      cursorY: 21,
      getLine: (absRow) => {
        const rel = absRow - baseY;
        if (rel < 0 || rel >= rows.length) return null;
        const text = rows[rel];
        return {
          translateToString: () => text,
          getCell: (c) => ({
            getChars: () => text[c] || ' ',
            getWidth: () => 1,
            extended: rel === 5 && c >= 5 && c <= 17 ? { urlId: 7 } : { urlId: 0 },
            isBgDefault: () => true,
            getBgColorMode: () => 0,
            getBgColor: () => 0,
            isInverse: () => false,
          }),
        };
      },
    };
    const screenEl = term1.element.querySelector('.xterm-screen') || term1.element;
    screenEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 480 }); // 8px/col, 20px/row

    let focusCount = 0;
    const origFocus = term1.focus.bind(term1);
    term1.focus = () => { focusCount += 1; origFocus(); };

    const tap = (clientX, clientY) => {
      const send = (type, touches) => {
        const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        body1.dispatchEvent(ev);
      };
      send('touchstart', [{ clientX, clientY }]);
      send('touchend', []);
    };

    // 1. Tap plain-text file path in output (row 3 -> y=65, col 10 -> x=82) passes relative viewportRow=3 and activates FilePreview
    tap(82, 65);
    expect(hitCalls.at(-1)).toEqual({ lineText: 'See plugins/demo.js:42 for details', col: 10, viewportRow: 3 });
    expect(activated.at(-1)).toEqual({
      hit: { kind: 'file', text: 'plugins/demo.js', lineRef: 42 },
      paneId: '%1',
      source: { serverId: target.serverId, paneId: '%1' },
    });
    expect(focusCount).toBe(0);

    // 2. Tap OSC 8 file:// link (row 5 -> y=105, col 8 -> x=66) parses lineRef & activates FilePreview
    tap(66, 105);
    expect(activated.at(-1)).toEqual({
      hit: { kind: 'file', text: '/srv/app-one/input-zone.js', href: null, lineRef: 11, fragment: null },
      paneId: '%1',
      source: { serverId: target.serverId, paneId: '%1' },
    });
    expect(focusCount).toBe(0);

    // 3. Tap file path INSIDE the active agy input box (row 21 -> y=425) opens keyboard instead of FilePreview
    const activatedBeforeInputTap = activated.length;
    tap(82, 425);
    expect(activated.length).toBe(activatedBeforeInputTap);
    expect(focusCount).toBe(1);

    // 4. Observer / read-only mode (inputAllowed: false) still allows tapping paths to preview files
    socket.onmessage({ data: JSON.stringify({ type: 'size-lease', protocol: 1, sizeLease: 'observer', inputAllowed: false, windowCols: 48, windowRows: 24, zoomed: false }) });
    focusCount = 0;
    tap(82, 65);
    expect(activated.length).toBe(activatedBeforeInputTap + 1);
    expect(focusCount).toBe(0);

    // 5. Shell mode: path on output row directly above prompt (cursorY - 1) opens FilePreview, while prompt row opens keyboard
    socket.onmessage({ data: JSON.stringify({ type: 'size-lease', protocol: 1, sizeLease: 'owner', inputAllowed: true, windowCols: 48, windowRows: 24, zoomed: false }) });
    sendLayout(socket, {
      windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 48, height: 24, command: 'fish' }],
      tree: { type: 'pane', paneId: '%1', width: 48, height: 24 },
    });
    rows[20] = 'ok';
    rows[21] = 'ok';
    rows[22] = 'plugins/demo.js:42';
    rows[23] = 'user@mac ~/projects/repo $ ';
    term1.buffer.active.cursorY = 23;
    const activatedBeforeShell = activated.length;
    tap(40, 445); // row 22 (cursorY - 1)
    expect(activated.length).toBe(activatedBeforeShell + 1);
    expect(focusCount).toBe(0);

    tap(88, 465); // row 23 (exact shell prompt row containing ~/projects/repo)
    expect(activated.length).toBe(activatedBeforeShell + 1);
    expect(focusCount).toBe(1);

    session.dispose();
    f.close();
  });

  it('delivers programmatic upload paste even after blur/stuck IME composition or Ctrl+C, and rejects closed sockets', async () => {
    const f = fixture({ mobile: true });
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    await session.ready;
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen();
    socket.onmessage({ data: JSON.stringify({ type: 'ready', protocol: 1 }) });
    sendLayout(socket, {
      windowCols: 48, windowRows: 24, zoomed: false, activePaneId: '%1',
      panes: [{ id: '%1', index: 0, active: true, width: 48, height: 24, command: 'agy' }],
      tree: { type: 'pane', paneId: '%1', width: 48, height: 24 },
    });
    socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%1', cols: 48, rows: 24, text: 'ready' }) });
    await Promise.resolve();

    const term = f.terminals[0];
    const entry = session.panes.get('%1');
    term.modes.bracketedPasteMode = true;
    term.paste = (str) => {
      const wrapped = term.modes.bracketedPasteMode && !term.options.ignoreBracketedPasteMode
        ? `\x1b[200~${str}\x1b[201~`
        : str;
      term._core.coreService.triggerDataEvent(wrapped, true);
    };

    // 1. Stuck IME composing state (mobile blur without compositionend) must be cleared on blur and never swallow upload paste
    term.textarea.dispatchEvent(new f.win.Event('compositionstart'));
    expect(entry.composing).toBe(true);
    term.textarea.dispatchEvent(new f.win.Event('blur'));
    expect(entry.composing).toBe(false);

    entry.composing = true;
    socket.sent.length = 0;
    expect(session.paste('/tmp/anymux-uploads/1_paste.png', '%1', { preserveBracketedPaste: true })).toBe(true);
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'input',
      paneId: '%1',
      data: '\x1b[200~/tmp/anymux-uploads/1_paste.png\x1b[201~',
    });

    // 2. Closed WebSocket or disabled stdin must report false instead of silently claiming success
    socket.readyState = 3;
    expect(session.canSendInput('%1')).toBe(false);
    expect(session.paste('/tmp/anymux-uploads/2_paste.png', '%1', { preserveBracketedPaste: true })).toBe(false);

    socket.readyState = 1;
    term.options.disableStdin = true;
    expect(session.canSendInput('%1')).toBe(false);
    expect(session.paste('/tmp/anymux-uploads/3_paste.png', '%1', { preserveBracketedPaste: true })).toBe(false);

    session.dispose();
    f.close();
  });

  it('defers snapshots, pre-sizes lazy panes, and skips off-stage shrink across mobile single-pane switches', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.win.MobileUI = { isMobile: () => true };
      const session = new SeamWindowSession(f.win, { container: f.host, target });
      Object.defineProperties(session.treeHost, {
        clientWidth: { configurable: true, get: () => 390 },
        clientHeight: { configurable: true, get: () => 621 },
      });
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();

      const panes = [
        { id: '%105', index: 0, active: true, width: 48, height: 35, command: 'agy' },
        { id: '%106', index: 1, active: false, width: 5, height: 18, command: 'claude' },
      ];
      const tree = {
        type: 'split', dir: 'row', width: 48, height: 35,
        children: [
          { type: 'pane', paneId: '%105', width: 42, height: 35 },
          { type: 'pane', paneId: '%106', width: 5, height: 35 },
        ],
      };
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 48, windowRows: 35, zoomed: true, sizeLease: 'owner', inputAllowed: true,
        foreignClient: false, soloClient: true, multiClientLayout: true,
      }) });
      sendLayout(socket, { windowCols: 48, windowRows: 35, zoomed: true, activePaneId: '%105', panes, tree });
      for (const t of f.terminals) {
        t._core._renderService.dimensions.css.cell = { width: 7.66, height: 17 };
      }
      socket.onmessage({ data: encodeSnapshotBinary({ paneId: '%105', seq: 0, cols: 48, rows: 35, text: 'p105' }) });
      expect(session.panes.get('%105').term.cols).toBe(48);

      // 1. Mobile solo swipe -> pane-focus(deferSnapshot: true) + zoom-pane before _renderTree, lazy %106 opens at full mobile width (not 5)
      socket.sent.length = 0;
      let sentBeforeRender = null;
      const origRender = session._renderTree.bind(session);
      session._renderTree = (...args) => {
        sentBeforeRender = socket.sent.slice();
        return origRender(...args);
      };
      session._stepMobilePane(1);
      session._renderTree = origRender;

      const focusIdx = sentBeforeRender.findIndex((m) => m.type === 'pane-focus' && m.paneId === '%106' && m.deferSnapshot === true);
      const zoomIdx = sentBeforeRender.findIndex((m) => m.type === 'zoom-pane' && m.paneId === '%106' && m.zoomed === true);
      expect(focusIdx).toBeGreaterThanOrEqual(0);
      expect(zoomIdx).toBeGreaterThan(focusIdx);
      expect(session.panes.get('%106').term.cols).toBeGreaterThanOrEqual(45);

      // 2. Intermediate unzoomed layout & final zoomed layout must NOT shrink off-stage %105 or pending-zoom %106 to narrow 5 cols
      sendLayout(socket, {
        windowCols: 48, windowRows: 35, zoomed: false, activePaneId: '%106',
        panes: [
          { id: '%105', index: 0, active: false, width: 5, height: 35, command: 'agy' },
          { id: '%106', index: 1, active: true, width: 5, height: 35, command: 'claude' },
        ],
        tree,
      });
      expect(session.panes.get('%105').term.cols).toBe(48);
      expect(session.panes.get('%106').term.cols).toBeGreaterThanOrEqual(45);

      sendLayout(socket, {
        windowCols: 48, windowRows: 35, zoomed: true, activePaneId: '%106',
        panes: [
          { id: '%105', index: 0, active: false, width: 5, height: 35, command: 'agy' },
          { id: '%106', index: 1, active: true, width: 48, height: 35, command: 'claude' },
        ],
        tree,
      });
      expect(session.panes.get('%105').term.cols).toBe(48);
      expect(session.panes.get('%106').term.cols).toBe(48);

      // 3. Multi-client mobile (!soloClient) switch to free narrow pane sends pane-focus(deferSnapshot: true) + immediate viewport-demand
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 122, windowRows: 35, zoomed: false, sizeLease: 'follow-peer', inputAllowed: true,
        foreignClient: false, soloClient: false, multiClientLayout: true,
        paneLeases: {
          '%105': { owner: true, inputAllowed: true, claimed: false },
          '%106': { owner: false, inputAllowed: false, driverDevice: 'desktop' },
          '%107': { owner: true, inputAllowed: true, claimed: false },
        },
      }) });
      sendLayout(socket, {
        windowCols: 122, windowRows: 35, zoomed: false, activePaneId: '%106',
        panes: [
          { id: '%105', index: 0, active: false, width: 5, height: 35, command: 'agy' },
          { id: '%106', index: 1, active: true, width: 110, height: 35, command: 'claude' },
          { id: '%107', index: 2, active: false, width: 5, height: 35, command: 'codex' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 122, height: 35,
          children: [
            { type: 'pane', paneId: '%105', width: 5, height: 35 },
            { type: 'pane', paneId: '%106', width: 110, height: 35 },
            { type: 'pane', paneId: '%107', width: 5, height: 35 },
          ],
        },
      });
      socket.sent.length = 0;
      session._stepMobilePane(1);
      const mcFocusIdx = socket.sent.findIndex((m) => m.type === 'pane-focus' && m.paneId === '%107' && m.deferSnapshot === true);
      const mcDemandIdx = socket.sent.findIndex((m) => m.type === 'viewport-demand' && m.mode === 'mobile' && m.panes?.[0]?.paneId === '%107');
      expect(mcFocusIdx).toBeGreaterThanOrEqual(0);
      expect(mcDemandIdx).toBeGreaterThan(mcFocusIdx);
      expect(session.panes.get('%107').term.cols).toBeGreaterThanOrEqual(45);

      session.dispose();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('getPaneLayoutSize reads unzoomed cell dimensions from layoutTree while zoomed and falls back to getPaneMeta', async () => {
    const f = fixture();
    const session = new SeamWindowSession(f.win, { container: f.host, target });
    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 148, windowRows: 63, zoomed: true, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      sendLayout(socket, {
        windowCols: 148,
        windowRows: 63,
        zoomed: true,
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 148, height: 62, title: 'Narrow Zoomed', command: 'zsh', cwd: '/repo' },
          { id: '%2', index: 1, active: false, width: 145, height: 62, title: 'Wide', command: 'zsh', cwd: '/repo' },
        ],
        tree: {
          type: 'split',
          dir: 'row',
          width: 148,
          height: 63,
          children: [
            { type: 'pane', paneId: '%1', width: 2, height: 63 },
            { type: 'pane', paneId: '%2', width: 145, height: 63 },
          ],
        },
      });

      expect(session.getPaneMeta('%1')).toMatchObject({ width: 148, height: 62 });
      expect(session.getPaneLayoutSize('%1')).toEqual({ width: 2, height: 63 });

      session.layoutTree = null;
      expect(session.getPaneLayoutSize('%1')).toEqual({ width: 148, height: 62 });
      expect(session.getPaneLayoutSize('%999')).toBeNull();
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('allows dragging pane rail in all view modes including single-pane windows, sets/clears __anymuxPaneDrag, respects read-only, and preserves tile swap', async () => {
    const f = fixture();
    const actions = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      onAction: (action, detail) => actions.push({ action, detail }),
    });
    const makeDT = () => {
      const data = new Map();
      return {
        effectAllowed: '',
        get types() { return [...data.keys()]; },
        setData(k, v) { data.set(k, String(v)); },
        getData(k) { return data.get(k) || ''; },
      };
    };
    const fireDrag = (el, type, dt) => {
      const ev = new f.win.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      el.dispatchEvent(ev);
      return ev;
    };

    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      // Single-pane window in tile, cockpit, deck, ribbon modes
      sendLayout(socket, {
        activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 120, height: 36, command: 'zsh' }],
        tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
      });

      for (const mode of ['tile', 'cockpit', 'deck', 'ribbon']) {
        session.setStageMode(mode);
        const rail = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
        expect(rail?.draggable).toBe(true);
        const dt = makeDT();
        const ev = fireDrag(rail, 'dragstart', dt);
        expect(ev.defaultPrevented).toBe(false);
        expect(f.win.__anymuxPaneDrag).toEqual({
          kind: 'stage-pane',
          serverId: 'dev',
          sessionId: '$1',
          windowId: '@1',
          paneId: '%1',
          paneIds: ['%1'],
          groupId: null,
          stageGroup: null,
          sourcePaneCount: 1,
        });
        expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(true);
        expect(dt.getData('text/plain')).toBe('stage-pane:%1');
        expect(JSON.parse(dt.getData('application/x-anymux-stage-pane'))).toEqual(f.win.__anymuxPaneDrag);

        fireDrag(rail, 'dragend', dt);
        expect(f.win.__anymuxPaneDrag).toBeNull();
        expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(false);
      }

      // Clicking a button inside rail prevents dragstart
      session.setStageMode('tile');
      const railBtn = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail button');
      const dtBtn = makeDT();
      const evBtn = fireDrag(railBtn, 'dragstart', dtBtn);
      expect(evBtn.defaultPrevented).toBe(true);
      expect(f.win.__anymuxPaneDrag).toBeNull();

      // Read-only (inputAllowed=false) prevents dragstart
      session.inputAllowed = false;
      const railRo = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
      const dtRo = makeDT();
      const evRo = fireDrag(railRo, 'dragstart', dtRo);
      expect(evRo.defaultPrevented).toBe(true);
      expect(f.win.__anymuxPaneDrag).toBeNull();
      session.inputAllowed = true;

      // Multi-pane tile swap still works and ignores self-drop
      sendLayout(socket, {
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 60, height: 36, command: 'zsh' },
          { id: '%2', index: 1, active: false, width: 59, height: 36, command: 'zsh' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 120, height: 36,
          children: [
            { type: 'pane', paneId: '%1', width: 60, height: 36 },
            { type: 'pane', paneId: '%2', width: 59, height: 36 },
          ],
        },
      });
      const rail1 = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
      const pane1 = f.host.querySelector('.seam-pane[data-pane-id="%1"]');
      const pane2 = f.host.querySelector('.seam-pane[data-pane-id="%2"]');
      const dtSwap = makeDT();
      fireDrag(rail1, 'dragstart', dtSwap);
      // Drop on self -> ignored
      fireDrag(pane1, 'drop', dtSwap);
      expect(actions).toEqual([]);
      // Drop on pane2 -> triggers swap-panes with clean paneId (no stage-pane: prefix)
      fireDrag(rail1, 'dragstart', dtSwap);
      fireDrag(pane2, 'drop', dtSwap);
      expect(actions).toEqual([{ action: 'swap-panes', detail: { paneId: '%1', targetPaneId: '%2' } }]);

      // Disposing session mid-drag clears __anymuxPaneDrag and body class
      fireDrag(rail1, 'dragstart', dtSwap);
      expect(f.win.__anymuxPaneDrag?.paneId).toBe('%1');
      session.dispose();
      expect(f.win.__anymuxPaneDrag).toBeNull();
      expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(false);
    } finally {
      session.dispose();
      f.close();
    }
  });

  it('adds move-to-window submenu to rail, staged/background cards, member row, workplane sheet, and group cards for tmux workspaces', async () => {
    const f = fixture();
    const actions = [];
    const menus = [];
    let workspace = {
      provider: 'tmux',
      instanceId: '42:123',
      sessions: [
        {
          id: '$1',
          name: 'main',
          windows: [
            { id: '@1', index: 0, name: 'code', panes: [{ id: '%1' }, { id: '%2' }, { id: '%3' }] },
            { id: '@2', index: 1, name: 'logs', panes: [{ id: '%5' }] },
          ],
        },
        {
          id: '$2',
          name: 'ops',
          windows: [
            { id: '@3', index: 0, name: 'deploy', panes: [{ id: '%6' }] },
          ],
        },
      ],
    };
    f.win.Store = {
      getState: () => ({ entities: { workspaceByServerId: { dev: workspace } } }),
    };
    f.win.ContextMenu = { open: (spec) => menus.push(spec), installLongPress: () => () => {} };

    const persisted = [];
    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target,
      stageMode: 'cockpit',
      onAction: (action, detail) => actions.push({ action, detail }),
      onStageViewChange: (st, meta) => { if (meta?.persist) persisted.push(st); },
    });

    try {
      await session.ready;
      const socket = f.sockets[0];
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage({ data: JSON.stringify({
        type: 'ready', protocol: 1, instanceId: '42:123', sessionId: '$1', windowId: '@1',
        windowCols: 120, windowRows: 36, zoomed: false, sizeLease: 'owner', inputAllowed: true, foreignClient: false, soloClient: true,
      }) });
      sendLayout(socket, {
        activePaneId: '%1',
        panes: [
          { id: '%1', index: 0, active: true, width: 40, height: 36, command: 'zsh' },
          { id: '%2', index: 1, active: false, width: 40, height: 36, command: 'zsh' },
          { id: '%3', index: 2, active: false, width: 38, height: 36, command: 'zsh' },
        ],
        tree: {
          type: 'split', dir: 'row', width: 120, height: 36,
          children: [
            { type: 'pane', paneId: '%1', width: 40, height: 36 },
            { type: 'pane', paneId: '%2', width: 40, height: 36 },
            { type: 'pane', paneId: '%3', width: 38, height: 36 },
          ],
        },
      });

      // 1. Rail context menu includes move-to-window submenu with multi-session labels & new-window items
      const rail1 = f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail');
      rail1.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const railMove = menus.at(-1).items.find((it) => it.id === 'move-to-window');
      expect(railMove?.label).toBe('移动到窗口');
      expect(railMove.children.filter((c) => !c.separator).map((c) => c.label)).toEqual([
        'main / logs',
        'ops / deploy',
        '新建窗口（main）',
        '新建窗口（ops）',
      ]);
      railMove.children.find((c) => c.id === 'move-to-win-@2').action();
      railMove.children.find((c) => c.id === 'move-to-session-$2').action();
      expect(actions).toEqual([
        {
          action: 'move-to-window',
          detail: {
            serverId: 'dev',
            sourceWindowId: '@1',
            paneId: '%1',
            paneIds: ['%1'],
            targetWindowId: '@2',
            groupId: null,
            stageGroup: null,
            targetLabel: 'main / logs',
          },
        },
        {
          action: 'move-to-window',
          detail: {
            serverId: 'dev',
            sourceWindowId: '@1',
            paneId: '%1',
            paneIds: ['%1'],
            targetSessionId: '$2',
            groupId: null,
            stageGroup: null,
            targetLabel: 'ops',
          },
        },
      ]);

      // 2. Staged card & background card context menus include move-to-window
      f.host.querySelector('.seam-wing-card[data-pane-id="%1"]')
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')?.children?.length).toBeGreaterThan(0);

      f.host.querySelector('.seam-wing-card[data-pane-id="%2"]')
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')?.children?.length).toBeGreaterThan(0);

      // 3. Split group (%1+%2): member row moves single pane, group card moves whole group with stageGroup
      session.splitPaneIntoStage('%2', 'right');
      const gid = session.activeStageGroupId;
      const memberRow2 = f.host.querySelector(`.seam-wing-card[data-group-id="${gid}"] .seam-group-member-row[data-pane-id="%2"]`);
      memberRow2.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')?.children?.length).toBeGreaterThan(0);

      actions.length = 0;
      const groupCard = f.host.querySelector(`.seam-wing-card.is-pane-group[data-group-id="${gid}"]`);
      groupCard.dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const groupMove = menus.at(-1).items.find((it) => it.id === 'move-to-window');
      expect(groupMove?.children?.length).toBeGreaterThan(0);
      groupMove.children.find((c) => c.id === 'move-to-win-@3').action();
      expect(actions[0]).toMatchObject({
        action: 'move-to-window',
        detail: {
          serverId: 'dev',
          sourceWindowId: '@1',
          paneId: '%1',
          paneIds: ['%1', '%2'],
          targetWindowId: '@3',
          groupId: gid,
        },
      });
      expect(actions[0].detail.stageGroup?.type).toBe('split');

      // 4. Workplane sheet context menu includes move-to-window
      session.setStageMode('workplane');
      f.host.querySelector('.seam-wp-sheet[data-pane-id="%3"]')
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')?.children?.length).toBeGreaterThan(0);

      // 5. removeMovedPanesFromStage prunes moved panes from stageGroup & stageGroups and persists
      session.setStageMode('cockpit');
      persisted.length = 0;
      expect(session.removeMovedPanesFromStage(['%1', '%2'])).toBe(true);
      expect(session.stageGroups).toEqual([]);
      expect(session.stageGroup).toEqual({ type: 'pane', paneId: '%3' });
      expect(persisted.length).toBe(1);

      // 6. Single-session single-window single-pane disables move-to-window; non-tmux omits it
      workspace = {
        provider: 'tmux',
        instanceId: '42:123',
        sessions: [{ id: '$1', name: 'main', windows: [{ id: '@1', index: 0, name: 'only', panes: [{ id: '%1' }] }] }],
      };
      sendLayout(socket, {
        activePaneId: '%1',
        panes: [{ id: '%1', index: 0, active: true, width: 120, height: 36, command: 'zsh' }],
        tree: { type: 'pane', paneId: '%1', width: 120, height: 36 },
      });
      f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail')
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')).toEqual({
        id: 'move-to-window',
        label: '移动到窗口',
        disabled: true,
      });

      workspace = { provider: 'ssh', sessions: [] };
      f.host.querySelector('.seam-pane[data-pane-id="%1"] .seam-rail')
        .dispatchEvent(new f.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(menus.at(-1).items.find((it) => it.id === 'move-to-window')).toBeUndefined();
    } finally {
      session.dispose();
      f.close();
    }
  });
});
