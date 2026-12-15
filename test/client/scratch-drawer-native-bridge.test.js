import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  isNativeTerminalTransient,
  readNativeTerminalGeometry,
} from '../../plugins/workbench/client/terminal/native-bridge.js';
import { SeamWindowSession } from '../../plugins/workbench/client/seam-window-session.js';

const SCRATCH_DRAWER_JS = readFileSync('plugins/scratch-drawer/client/js/scratch-drawer.js', 'utf8');
const SCRATCH_DRAWER_CSS = readFileSync('plugins/scratch-drawer/client/css/scratch-drawer.css', 'utf8');
const SLOTS_SRC = readFileSync('plugins/ui/client/js/slots.js', 'utf8');
const ROUTER_SRC = readFileSync('plugins/ui/client/js/router.js', 'utf8');
const STORE_SRC = readFileSync('plugins/ui/client/js/store.js', 'utf8');
const API_SRC = readFileSync('plugins/ui/client/js/api.js', 'utf8');

const doms = [];
afterEach(() => {
  vi.useRealTimers();
  while (doms.length) {
    doms.pop().window.close();
  }
});

function setRect(node, x, y, width, height) {
  node.getBoundingClientRect = () => ({
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
  });
}

function createBridgeDom({ withCss = true } = {}) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><head>${withCss ? `<style>${SCRATCH_DRAWER_CSS}</style>` : ''}</head><body>
      <header class="workspace-chrome">
        <div id="ms-top-actions"></div>
      </header>
      <div id="host"></div>
      <div id="ms-toast"></div>
    </body></html>`,
    { url: 'https://panel.test', runScripts: 'outside-only' },
  );
  doms.push(dom);
  const { window: win } = dom;
  const doc = win.document;
  Object.defineProperty(doc.documentElement, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(doc.documentElement, 'clientHeight', { configurable: true, value: 800 });
  Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1000 });
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: 800 });
  return { dom, win, doc };
}

function makeNativeSessionFixture() {
  const { win, doc } = createBridgeDom();
  Object.defineProperty(win.navigator, 'platform', { value: 'MacIntel', configurable: true });
  win.eval(SLOTS_SRC);
  win.eval(ROUTER_SRC);
  win.eval(STORE_SRC);
  win.eval(API_SRC);

  const messages = [];
  win.__anymuxNativeTerminal = true;
  win.webkit = {
    messageHandlers: {
      anymuxNativeTerminal: {
        postMessage: (message) => messages.push(message),
      },
    },
  };
  win.FitAddon = { FitAddon: class { fit() {} } };
  win.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  win.TerminalFonts = { coreReady: () => Promise.resolve(true), ensure: () => Promise.resolve(false) };
  win.Theme = { getTerminalTheme: () => ({ background: '#000' }), supportsTransparency: () => true };
  win.Auth = { wsTokenParam: () => 'token=secret' };
  win.Api = {
    nodeUrl: (server, path) => '/n/' + server + path,
    get: vi.fn(async (url) => {
      if (url.startsWith('/api/scratch-hub')) {
        return {
          data: {
            version: 1,
            revision: 1,
            prefs: {
              activeTab: 'scratchpad',
              scope: 'window',
              height: 340,
              translucent: false,
              pinned: false,
              followCwd: true,
            },
            globalNote: { text: '', updatedAt: 1 },
            windowNotes: {},
            promptQueue: [],
            snippets: [],
            clipRing: [],
            recentWords: [],
          },
        };
      }
      return { data: {} };
    }),
    put: vi.fn(async (_url, body) => ({ data: { ...body, revision: 2 } })),
    post: vi.fn(async () => ({ data: {} })),
  };
  win.Store.setServers([{ id: 'dev', name: 'Dev', kind: 'remote' }]);
  win.Store.setWorkspace('dev', {
    serverId: 'dev',
    instanceId: '42:123',
    provider: 'tmux',
    sessions: [
      { id: '$1', name: 'work', windows: [{ id: '@1', index: 0, name: 'main', panes: [{ id: '%1', active: true }] }] },
    ],
  });
  win.TerminalTarget = { serverId: 'dev', provider: 'tmux', sessionId: '$1', windowId: '@1' };
  win.PanelSlots.hasPlugin = (id) => id === 'scratch-drawer';
  win.MobileUI = { isMobile: () => false };

  const host = doc.getElementById('host');
  Object.defineProperties(host, {
    clientWidth: { configurable: true, value: 960 },
    clientHeight: { configurable: true, value: 700 },
  });

  return { win, doc, host, messages };
}

function sendLayout(event) {
  event('message', {
    data: JSON.stringify({
      type: 'layout',
      windowId: '@1',
      windowCols: 120,
      windowRows: 36,
      zoomed: false,
      activePaneId: '%1',
      layoutString: 'mock',
      tree: {
        type: 'split',
        dir: 'row',
        width: 120,
        height: 36,
        children: [
          { type: 'pane', paneId: '%1', width: 60, height: 36 },
          { type: 'pane', paneId: '%2', width: 59, height: 36 },
        ],
      },
      panes: [
        { id: '%1', index: 0, active: true, width: 60, height: 36, cwd: '/srv/a', command: 'zsh' },
        { id: '%2', index: 1, active: false, width: 59, height: 36, cwd: '/srv/b', command: 'vim' },
      ],
    }),
  });
}

describe('scratch-drawer macOS native Metal bridge & shortcut forwarding', () => {
  it('treats unpinned drawer and backdrop as transient, and pinned drawer as non-transient', () => {
    const { doc } = createBridgeDom();
    const edgeTrigger = doc.createElement('button');
    edgeTrigger.className = 'sd-edge-trigger';
    const backdrop = doc.createElement('div');
    backdrop.className = 'sd-drawer-backdrop';
    const drawer = doc.createElement('section');
    drawer.className = 'sd-drawer';
    const textarea = doc.createElement('textarea');
    textarea.className = 'sd-note-textarea';
    drawer.append(textarea);
    doc.body.append(edgeTrigger, backdrop, drawer);

    // Closed state: not transient
    expect(isNativeTerminalTransient(edgeTrigger)).toBe(false);
    expect(isNativeTerminalTransient(backdrop)).toBe(false);
    expect(isNativeTerminalTransient(drawer)).toBe(false);
    expect(isNativeTerminalTransient(textarea)).toBe(false);

    // Unpinned open state: both drawer (plus children) and backdrop are transient
    drawer.classList.add('is-open');
    backdrop.classList.add('is-open');
    expect(isNativeTerminalTransient(drawer)).toBe(true);
    expect(isNativeTerminalTransient(textarea)).toBe(true);
    expect(isNativeTerminalTransient(backdrop)).toBe(true);

    // Pinned open state: drawer is NOT transient and backdrop has no .is-open
    drawer.classList.add('is-pinned');
    backdrop.classList.remove('is-open');
    expect(isNativeTerminalTransient(drawer)).toBe(false);
    expect(isNativeTerminalTransient(textarea)).toBe(false);
    expect(isNativeTerminalTransient(backdrop)).toBe(false);
  });

  it('blocks Metal for unpinned drawer and reports drawer-only occlusions when pinned', () => {
    const { win, doc } = createBridgeDom();
    const stage = doc.createElement('div');
    stage.className = 'seam-viewport';
    const pane1El = doc.createElement('div');
    pane1El.className = 'seam-native-terminal';
    const pane2El = doc.createElement('div');
    pane2El.className = 'seam-native-terminal';
    stage.append(pane1El, pane2El);

    const backdrop = doc.createElement('div');
    backdrop.className = 'sd-drawer-backdrop';
    const drawer = doc.createElement('section');
    drawer.className = 'sd-drawer';
    doc.body.append(stage, backdrop, drawer);

    setRect(stage, 40, 44, 700, 540);
    setRect(pane1El, 40, 60, 340, 500);
    setRect(pane2El, 390, 60, 340, 500);
    setRect(backdrop, 0, 44, 1000, 756);
    setRect(drawer, 110, 44, 560, 340);

    const panes = new Map([
      ['%1', { paneId: '%1', nativePlaceholder: pane1El }],
      ['%2', { paneId: '%2', nativePlaceholder: pane2El }],
    ]);

    // 1. Closed: unblocked and zero occlusions
    const closedGeom = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(closedGeom.blocked).toBe(false);
    expect(closedGeom.obscured).toBe(false);
    expect(closedGeom.panes.map((p) => p.occlusions)).toEqual([[], []]);

    // 2. Unpinned open: blocked = true, obscured = false
    drawer.classList.add('is-open');
    backdrop.classList.add('is-open');
    const unpinnedGeom = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(unpinnedGeom.blocked).toBe(true);
    expect(unpinnedGeom.obscured).toBe(false);

    // 3. Pinned open: blocked = false, obscured = false, occlusions mask ONLY the drawer rect
    drawer.classList.add('is-pinned');
    backdrop.classList.remove('is-open');
    const pinnedGeom = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(pinnedGeom.blocked).toBe(false);
    expect(pinnedGeom.obscured).toBe(false);
    expect(pinnedGeom.panes[0].occlusions).toEqual([{ x: 110, y: 60, width: 270, height: 324 }]);
    expect(pinnedGeom.panes[1].occlusions).toEqual([{ x: 390, y: 60, width: 280, height: 324 }]);

    // 4. Pinned drawer moved over pane 1 only leaves pane 2 completely unoccluded
    setRect(drawer, 100, 44, 200, 200);
    const partialGeom = readNativeTerminalGeometry(win, stage, panes, () => true, { visible: true, dragging: false });
    expect(partialGeom.blocked).toBe(false);
    expect(partialGeom.panes[0].occlusions).toEqual([{ x: 100, y: 60, width: 200, height: 184 }]);
    expect(partialGeom.panes[1].occlusions).toEqual([]);
  });

  it('bridges native Backslash shortcut events to KeyboardEvent on nativePlaceholder', async () => {
    const f = makeNativeSessionFixture();
    const shortcuts = [];
    f.doc.addEventListener('keydown', (e) => {
      shortcuts.push({
        target: e.target,
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });
    });

    const session = new SeamWindowSession(f.win, {
      container: f.host,
      target: { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c-test' },
    });
    try {
      await session.ready;
      const { id } = f.messages.find((m) => m.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout(event);
      event('frame', { kind: 'snapshot', paneId: '%2' });

      const placeholder = f.host.querySelector('.seam-pane[data-pane-id="%2"] .seam-native-terminal');
      event('shortcut', { paneId: '%2', data: '\\' });
      expect(shortcuts.at(-1)).toEqual({
        target: placeholder,
        key: '\\',
        code: 'Backslash',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      });

      event('shortcut', { paneId: '%2', data: '\\', meta: false, ctrl: true, alt: false, shift: false });
      expect(shortcuts.at(-1)).toEqual({
        target: placeholder,
        key: '\\',
        code: 'Backslash',
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      });
    } finally {
      session.dispose();
    }
  });

  it('toggles ScratchDrawer on native Cmd+\\ and syncs Metal obstruction geometry across unpinned/pinned states', async () => {
    const f = makeNativeSessionFixture();
    const dispatched = [];
    f.doc.addEventListener('keydown', (e) => {
      dispatched.push({
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });
    }, true);

    f.win.eval(SCRATCH_DRAWER_JS);
    await f.win.ScratchDrawer.ready;

    const session = new SeamWindowSession(f.win, { container: f.host, target: { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', clientId: 'c-test' } });
    try {
      await session.ready;
      const { id } = f.messages.find((m) => m.action === 'open');
      const event = (type, props = {}) => f.win.__anymuxNativeTerminalEvent({ id, type, ...props });
      event('open');
      event('message', { data: JSON.stringify({ type: 'ready', protocol: 1 }) });
      sendLayout(event);

      const stage = f.host.querySelector('.seam-viewport');
      const [left, right] = f.host.querySelectorAll('.seam-native-terminal');
      setRect(stage, 40, 44, 700, 540);
      setRect(left, 40, 60, 340, 500);
      setRect(right, 390, 60, 340, 500);

      event('frame', { kind: 'snapshot', paneId: '%1' });
      event('frame', { kind: 'snapshot', paneId: '%2' });
      event('focus', { paneId: '%1' });
      expect(session.nativeKeyboardPane).toBe('%1');

      // Native Cmd+\ shortcut opens ScratchDrawer and dispatches Backslash KeyboardEvent
      event('shortcut', { paneId: '%1', data: '\\', shift: false, alt: false, meta: true });
      expect(dispatched.at(-1)).toEqual({
        key: '\\',
        code: 'Backslash',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      });
      const drawer = f.doc.querySelector('.sd-drawer');
      const backdrop = f.doc.querySelector('.sd-drawer-backdrop');
      expect(drawer).not.toBeNull();
      expect(drawer.classList.contains('is-open')).toBe(true);
      expect(backdrop.classList.contains('is-open')).toBe(true);

      setRect(drawer, 110, 44, 560, 340);
      setRect(backdrop, 0, 44, 1000, 756);

      const waitForGeometry = () => new Promise((resolve) => f.win.setTimeout(resolve, 35));
      await waitForGeometry();
      const latestGeom = () => f.messages.findLast((m) => m.action === 'geometry');
      expect(latestGeom().blocked).toBe(true);

      // Focus inside unpinned drawer keeps nativeKeyboardPane so closing restores Metal focus
      const textarea = drawer.querySelector('.sd-note-textarea');
      textarea.dispatchEvent(new f.win.FocusEvent('focusin', { bubbles: true }));
      expect(session.nativeKeyboardPane).toBe('%1');

      // Default meta (omitted) also resolves metaKey: true; pressing Cmd+\ again closes drawer
      event('shortcut', { paneId: '%1', data: '\\' });
      expect(drawer.classList.contains('is-open')).toBe(false);
      await waitForGeometry();
      expect(latestGeom().blocked).toBe(false);

      // Pinning the drawer leaves Metal unblocked while masking drawer rect and clearing transient focus lock
      f.win.ScratchDrawer.open('scratchpad');
      const pinBtn = drawer.querySelector('[data-sd-action="pin"]');
      pinBtn.click();
      await Promise.resolve();
      expect(drawer.classList.contains('is-pinned')).toBe(true);
      expect(backdrop.classList.contains('is-open')).toBe(false);
      await waitForGeometry();
      expect(latestGeom().blocked).toBe(false);
      expect(latestGeom().panes[0].occlusions).toEqual([{ x: 110, y: 60, width: 270, height: 324 }]);

      event('focus', { paneId: '%1' });
      expect(session.nativeKeyboardPane).toBe('%1');
      textarea.dispatchEvent(new f.win.FocusEvent('focusin', { bubbles: true }));
      expect(session.nativeKeyboardPane).toBeNull();

      // Explicit meta: false does not toggle Mac Cmd+\ drawer
      const openBefore = drawer.classList.contains('is-open');
      event('shortcut', { paneId: '%1', data: '\\', meta: false, ctrl: true });
      expect(dispatched.at(-1)).toEqual({
        key: '\\',
        code: 'Backslash',
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      });
      expect(drawer.classList.contains('is-open')).toBe(openBefore);
    } finally {
      session.dispose();
    }
  });
});
