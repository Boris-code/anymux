import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { indexSource } from '../helpers/pages.js';

const SLOTS_SRC = readFileSync('plugins/ui/client/js/slots.js', 'utf8');
const ROUTER_SRC = readFileSync('plugins/ui/client/js/router.js', 'utf8');
const STORE_SRC = readFileSync('plugins/ui/client/js/store.js', 'utf8');
const API_SRC = readFileSync('plugins/ui/client/js/api.js', 'utf8');
const LOOKUP_SRC = readFileSync('plugins/scratch-drawer/client/js/lookup-engine.js', 'utf8');
const SETTINGS_SRC = readFileSync('plugins/scratch-drawer/client/js/scratch-drawer-settings.js', 'utf8');

function readDrawerAssets() {
  return {
    js: readFileSync('plugins/scratch-drawer/client/js/scratch-drawer.js', 'utf8'),
    css: readFileSync('plugins/scratch-drawer/client/css/scratch-drawer.css', 'utf8'),
    manifest: JSON.parse(readFileSync('plugins/scratch-drawer/client/page.json', 'utf8')),
  };
}

function makeInitialState(overrides = {}) {
  return {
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
    globalNote: { text: 'global initial', updatedAt: 100 },
    windowNotes: {
      'local::inst-1::@1': {
        serverId: 'local',
        instanceId: 'inst-1',
        windowId: '@1',
        sessionName: 'work',
        windowIndex: 0,
        windowName: 'editor',
        text: 'window initial note',
        updatedAt: 100,
      },
    },
    promptQueue: [
      { id: 'pr_1', text: 'Run all tests and summarize failures', sent: false, createdAt: 10, updatedAt: 10 },
    ],
    snippets: [
      {
        id: 'sn_ports',
        title: '查看端口占用',
        text: 'lsof -nP -iTCP:{{port}} -sTCP:LISTEN',
        tags: ['network'],
        useCount: 2,
        pinned: false,
        createdAt: 10,
        updatedAt: 10,
      },
      {
        id: 'sn_plain',
        title: 'Git Status',
        text: 'git status -sb',
        tags: ['git'],
        useCount: 1,
        pinned: false,
        createdAt: 10,
        updatedAt: 10,
      },
    ],
    clipRing: [
      {
        id: 'cl_1',
        text: 'copied snippet 1',
        from: '本机',
        paneId: '%1',
        pinned: false,
        createdAt: 10,
        updatedAt: 10,
      },
    ],
    recentWords: ['idempotent'],
    ...overrides,
  };
}

let activeDom = null;

function setupDrawer({
  platform = 'MacIntel',
  width = 1280,
  height = 800,
  initialState = makeInitialState(),
  serverId = 'local',
  workspace = null,
  health = null,
  hasScratchPlugin = true,
  failPut = false,
  busyRun = false,
} = {}) {
  const { js, css } = readDrawerAssets();
  const dom = new JSDOM(`<!DOCTYPE html><html><head><style>${css}</style></head><body>
    <div class="ms-app">
      <header class="workspace-chrome">
        <div class="brand">Anymux</div>
        <div class="ms-topbar" id="ms-topbar">
          <div class="crumbs"></div>
          <div class="top-actions" id="ms-top-actions"></div>
        </div>
      </header>
      <main class="ms-main">
        <header class="mobile-header">
          <button class="mobile-workspace-trigger"></button>
          <div class="mobile-tools" id="ms-mobile-tools"></div>
        </header>
        <div class="ms-content" id="ms-view">
          <button id="main-focus-target" type="button">Main Focus</button>
        </div>
      </main>
    </div>
    <div id="ms-toast"></div>
  </body></html>`, {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  activeDom = dom;
  const win = dom.window;
  Object.defineProperty(win.navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(win, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: height, configurable: true });

  win.eval(SLOTS_SRC);
  win.eval(ROUTER_SRC);
  win.eval(STORE_SRC);
  win.eval(API_SRC);

  const defaultWs = workspace || {
    serverId,
    instanceId: 'inst-1',
    provider: 'tmux',
    sessions: [
      {
        id: '$1',
        name: 'work',
        windows: [{ id: '@1', index: 0, name: 'editor', panes: [{ id: '%1', command: 'zsh', active: true }] }],
      },
    ],
  };

  win.Store.setServers([
    { id: 'local', name: '本机', kind: 'local' },
    { id: 'remote-1', name: '生产主机', kind: 'remote' },
  ]);
  win.Store.setWorkspace(serverId, defaultWs);
  if (health) win.Store.setHealth(serverId, health);
  win.Store.setRoute({ name: 'terminal', params: { serverId, sessionId: '$1', windowId: '@1', paneId: '%1' } });

  win.TerminalTarget = {
    serverId,
    provider: defaultWs.provider,
    sessionId: '$1',
    windowId: '@1',
    hasNode: () => !(health && health.node && health.node.installed === false),
  };

  const toasts = [];
  win.AppShell = {
    activeServerId: () => win.TerminalTarget.serverId,
    server: (sid) => win.Store.getState().entities.serversById[sid] || null,
    workspace: (sid) => win.Store.getState().entities.workspaceByServerId[sid] || null,
    health: (sid) => win.Store.getState().entities.healthByServerId[sid] || { state: 'online' },
    toast: vi.fn((msg) => toasts.push({ msg })),
  };
  win.ServersPage = { settingsSection: 'appearance' };
  win.PanelSlots.hasPlugin = vi.fn((id) => (id === 'scratch-drawer' ? hasScratchPlugin : true));

  const focusedContextMock = vi.fn(async () => ({
    serverId: win.TerminalTarget.serverId,
    sessionId: '$1',
    windowId: '@1',
    paneId: '%1',
    instanceId: defaultWs.instanceId,
  }));
  win.Blocks = {
    ui: {
      selectedContext: () => ({
        serverId: win.TerminalTarget.serverId,
        sessionId: '$1',
        windowId: '@1',
        paneId: '%1',
        instanceId: defaultWs.instanceId,
        onTerminal: true,
      }),
      focusedContext: focusedContextMock,
      toast: vi.fn((msg, opts) => toasts.push({ msg, opts })),
    },
  };

  win.Auth = {
    headers: () => ({ Authorization: 'Bearer tok-123' }),
    wsTokenParam: () => 'token=tok-123',
  };

  // Fake clipboard
  const copiedTexts = [];
  Object.defineProperty(win.navigator, 'clipboard', {
    value: { writeText: vi.fn(async (t) => { copiedTexts.push(t); }) },
    configurable: true,
  });
  Object.defineProperty(win, 'isSecureContext', { value: true, configurable: true });

  // Fake xterm + FitAddon + Unicode11Addon
  const createdTerms = [];
  win.Terminal = class FakeTerminal {
    constructor(opts) {
      this.options = opts || {};
      this.cols = 80;
      this.rows = 16;
      this.addons = [];
      this._dataHandlers = [];
      this.unicode = { activeVersion: '6' };
      this.write = vi.fn();
      this.reset = vi.fn();
      this.focus = vi.fn(() => {
        if (this.textarea) this.textarea.focus();
      });
      this.dispose = vi.fn();
      this.loadAddon = vi.fn((addon) => {
        this.addons.push(addon);
        if (addon.activate) addon.activate(this);
      });
      this.open = vi.fn((container) => {
        this.element = win.document.createElement('div');
        this.element.className = 'xterm';
        this.textarea = win.document.createElement('textarea');
        this.textarea.className = 'xterm-helper-textarea';
        this.element.appendChild(this.textarea);
        container.appendChild(this.element);
      });
      this.onData = vi.fn((cb) => {
        this._dataHandlers.push(cb);
        return { dispose: () => {} };
      });
      createdTerms.push(this);
    }
    emitData(data) {
      this._dataHandlers.forEach((cb) => cb(data));
    }
  };
  win.FitAddon = {
    FitAddon: class {
      activate(term) { this.term = term; }
      fit() {
        if (this.term) {
          this.term.cols = 92;
          this.term.rows = 20;
        }
      }
      dispose() {}
    },
  };
  win.Unicode11Addon = {
    Unicode11Addon: class {
      activate() {}
      dispose() {}
    },
  };

  // Fake WebSocket
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      win.setTimeout(() => {
        this.readyState = 1;
        if (this.onopen) this.onopen({});
      }, 0);
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
    emitMessage(obj) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
    }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code: 1000 });
    }
  }
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.CLOSED = 3;
  win.WebSocket = FakeWebSocket;

  // Server state & API mocks
  let serverState = JSON.parse(JSON.stringify(initialState));
  const apiCalls = { get: [], post: [], put: [] };
  let shouldFailPut = failPut;
  let shouldBusyRun = busyRun;

  win.Api.get = vi.fn(async (path) => {
    apiCalls.get.push(path);
    if (path === '/api/scratch-hub/state') {
      return JSON.parse(JSON.stringify(serverState));
    }
    if (path.startsWith('/api/scratch-hub/dict?')) {
      const q = new URL('http://localhost' + path).searchParams.get('q') || '';
      return {
        word: q,
        found: true,
        source: 'glossary',
        phonetic: '/ɪˈfɛmərəl/',
        pos: 'adj.',
        meaningZh: '短暂的，瞬态的',
        meaningEn: 'Lasting for a very short time.',
        example: 'Use ephemeral containers for CI.',
      };
    }
    if (path.includes('/api/scratch-drawer/pane-capture')) {
      return { paneId: '%1', lines: 20, text: 'line-1\nline-2' };
    }
    if (path.endsWith('/api/files/tmux-buffer')) {
      return { raw: 'tmux pasted buffer text', path: 'tmux pasted buffer text' };
    }
    return {};
  });

  win.Api.put = vi.fn(async (path, body) => {
    apiCalls.put.push({ path, body });
    if (path === '/api/scratch-hub/state') {
      if (shouldFailPut) {
        const err = new Error('Network unavailable');
        err.status = 0;
        throw err;
      }
      serverState.revision += 1;
      if (body.prefs) serverState.prefs = { ...serverState.prefs, ...body.prefs };
      if (body.globalNote) serverState.globalNote = { text: body.globalNote.text, updatedAt: Date.now() };
      if (body.windowNote) {
        const key = `${body.windowNote.serverId || 'local'}::${body.windowNote.instanceId || ''}::${body.windowNote.windowId}`;
        serverState.windowNotes[key] = { ...body.windowNote, updatedAt: Date.now() };
      }
      if (Array.isArray(body.recentWords)) serverState.recentWords = body.recentWords;
      if (Array.isArray(body.promptOps)) {
        for (const op of body.promptOps) {
          if (op.op === 'upsert') {
            const idx = serverState.promptQueue.findIndex((i) => i.id === op.item.id);
            if (idx >= 0) serverState.promptQueue[idx] = { ...serverState.promptQueue[idx], ...op.item };
            else serverState.promptQueue.push({ id: op.item.id || `pr_${Date.now()}`, sent: false, ...op.item });
          } else if (op.op === 'delete') {
            serverState.promptQueue = serverState.promptQueue.filter((i) => i.id !== op.id);
          } else if (op.op === 'reorder') {
            const rank = new Map(op.ids.map((id, i) => [id, i]));
            serverState.promptQueue.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
          }
        }
      }
      if (Array.isArray(body.snippetOps)) {
        for (const op of body.snippetOps) {
          if (op.op === 'upsert') {
            const idx = serverState.snippets.findIndex((i) => i.id === op.item.id);
            if (idx >= 0) serverState.snippets[idx] = { ...serverState.snippets[idx], ...op.item };
            else serverState.snippets.push({ id: op.item.id || `sn_${Date.now()}`, useCount: 0, tags: [], ...op.item });
          } else if (op.op === 'delete') {
            serverState.snippets = serverState.snippets.filter((i) => i.id !== op.id);
          }
        }
      }
      if (Array.isArray(body.clipOps)) {
        for (const op of body.clipOps) {
          if (op.op === 'upsert') {
            const idx = serverState.clipRing.findIndex((i) => i.id === op.item.id);
            if (idx >= 0) serverState.clipRing[idx] = { ...serverState.clipRing[idx], ...op.item };
            else serverState.clipRing.unshift({ id: op.item.id || `cl_${Date.now()}`, pinned: false, ...op.item });
          } else if (op.op === 'delete') {
            serverState.clipRing = serverState.clipRing.filter((i) => i.id !== op.id);
          }
        }
      }
      return {
        revision: serverState.revision,
        state: JSON.parse(JSON.stringify(serverState)),
        changed: true,
      };
    }
    return {};
  });

  win.Api.post = vi.fn(async (path, body) => {
    apiCalls.post.push({ path, body });
    if (path.endsWith('/api/scratch-drawer/shell')) {
      return { instanceId: 'inst-1', sessionId: '$99', windowId: '@99', paneId: '%99', cwd: '/tmp/proj' };
    }
    if (path.endsWith('/api/scratch-drawer/shell/cwd')) {
      return { synced: true, cwd: '/tmp/proj' };
    }
    if (path.endsWith('/api/scratch-drawer/shell/run')) {
      if (shouldBusyRun) {
        const err = new Error('Scratch shell is busy running vim');
        err.status = 409;
        err.code = 'SCRATCH_SHELL_BUSY';
        throw err;
      }
      return { executed: true, paneId: '%99', cwd: '/tmp/proj', synced: true };
    }
    if (path.endsWith('/api/scratch-drawer/shell/reset')) {
      return { instanceId: 'inst-1', sessionId: '$99', windowId: '@99', paneId: '%100', cwd: '/tmp/proj' };
    }
    if (path.endsWith('/api/agent-docs/prefill')) {
      return { paneId: body.paneId, prefilledBytes: body.text.length };
    }
    return {};
  });

  win.eval(LOOKUP_SRC);
  win.eval(SETTINGS_SRC);
  win.eval(js);

  return {
    win,
    doc: win.document,
    drawer: win.ScratchDrawer,
    apiCalls,
    toasts,
    copiedTexts,
    createdTerms,
    sockets,
    focusedContextMock,
    setFailPut: (val) => { shouldFailPut = val; },
    setBusyRun: (val) => { shouldBusyRun = val; },
    setServerState: (next) => { serverState = next; },
    getServerState: () => serverState,
  };
}

afterEach(() => {
  vi.useRealTimers();
  activeDom?.window.close();
  activeDom = null;
});

describe('ScratchDrawer Option B UI, triggers, keyboard, and page manifest', () => {
  it('loads assets in page.json AFTER ui, terminal, and command-palette, registers 5 PanelSlots.commands, and mounts triggers cleanly', () => {
    const { manifest, css } = readDrawerAssets();
    expect(manifest.head.some((h) => h.style === '/css/scratch-drawer.css')).toBe(true);
    const bodyScripts = manifest.body.map((b) => b.script);
    expect(bodyScripts).toEqual([
      '/js/lookup-engine.js',
      '/js/scratch-drawer-settings.js',
      '/js/scratch-drawer.js',
    ]);
    const html = indexSource();
    const orderCheck = [
      '/vendor/xterm/xterm.js',
      '/js/app.js',
      '/js/command-palette.js',
      '/js/ms-app.js',
      '/js/workspace-commands.js',
      '/js/lookup-engine.js',
      '/js/scratch-drawer-settings.js',
      '/js/scratch-drawer.js',
    ];
    const indices = orderCheck.map((s) => html.indexOf(s));
    for (let i = 0; i < indices.length; i += 1) {
      expect(indices[i]).toBeGreaterThan(-1);
      if (i > 0) expect(indices[i]).toBeGreaterThan(indices[i - 1]);
    }

    // Geometry & non-interference CSS checks
    expect(css).toContain('top: var(--workspace-chrome-height, 44px)');
    expect(css).toContain('z-index: 12000');
    expect(css).toContain('z-index: 11990');
    expect(css).toContain('width: min(780px, calc(100vw - 96px))');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('--mobile-viewport-height');

    const { win, doc } = setupDrawer();
    const cmdIds = win.PanelSlots.commands.list().map((c) => c.id);
    expect(cmdIds).toEqual(expect.arrayContaining([
      'scratch-drawer',
      'scratch-note',
      'scratch-lookup',
      'scratch-shell',
      'scratch-clips',
    ]));

    // 3px .sd-edge-trigger mounted inside .workspace-chrome bottom center (0px protrusion)
    const chrome = doc.querySelector('.workspace-chrome');
    const edge = chrome.querySelector('.sd-edge-trigger');
    expect(edge).not.toBeNull();
    expect(win.getComputedStyle(edge).height).toBe('3px');
    expect(win.getComputedStyle(edge).bottom).toBe('0px');

    // Desktop topbar trigger inside #ms-top-actions; mobile trigger inside .mobile-header
    const topBtn = doc.querySelector('#ms-top-actions .sd-topbar-trigger');
    const mobileBtn = doc.querySelector('.mobile-header .sd-mobile-trigger');
    expect(topBtn).not.toBeNull();
    expect(mobileBtn).not.toBeNull();

    // Verify desktop trigger survives #ms-top-actions clear (e.g. embedTerminalChrome)
    doc.getElementById('ms-top-actions').innerHTML = '';
    return Promise.resolve().then(() => {
      expect(doc.querySelector('#ms-top-actions .sd-topbar-trigger')).not.toBeNull();
    });
  });

  it('toggles with Cmd+\\ on macOS and Ctrl+\\ on non-macOS, hides hairline on open, and respects Esc semantics', async () => {
    const mac = setupDrawer({ platform: 'MacIntel' });
    const drawerEl = mac.doc.querySelector('.sd-drawer');
    const backdropEl = mac.doc.querySelector('.sd-drawer-backdrop');
    const edgeEl = mac.doc.querySelector('.sd-edge-trigger');
    const mainBtn = mac.doc.getElementById('main-focus-target');
    mainBtn.focus();

    // Clicking .sd-edge-trigger opens drawer & hides hairline
    edgeEl.click();
    expect(mac.drawer.isOpen()).toBe(true);
    expect(drawerEl.classList.contains('is-open')).toBe(true);
    expect(backdropEl.classList.contains('is-open')).toBe(true);
    expect(edgeEl.hidden).toBe(true);

    // Esc closes on Scratchpad and restores focus to previous opener
    mac.doc.dispatchEvent(new mac.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(mac.drawer.isOpen()).toBe(false);
    expect(edgeEl.hidden).toBe(false);
    expect(mac.doc.activeElement).toBe(mainBtn);

    // Cmd+\ toggles on macOS
    mac.doc.dispatchEvent(new mac.win.KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true, cancelable: true }));
    expect(mac.drawer.isOpen()).toBe(true);
    mac.doc.dispatchEvent(new mac.win.KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true, cancelable: true }));
    expect(mac.drawer.isOpen()).toBe(false);

    // Ctrl+\ does NOT trigger on macOS (kept for terminal)
    mac.doc.dispatchEvent(new mac.win.KeyboardEvent('keydown', { key: '\\', code: 'Backslash', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(mac.drawer.isOpen()).toBe(false);

    // Non-macOS uses Ctrl+\
    activeDom.window.close();
    const linux = setupDrawer({ platform: 'Linux x86_64' });
    linux.doc.dispatchEvent(new linux.win.KeyboardEvent('keydown', { key: '\\', code: 'Backslash', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(linux.drawer.isOpen()).toBe(true);

    // Esc inside .sd-shell-term MUST NOT close drawer
    await linux.drawer.open('shell');
    const shellTerm = linux.doc.querySelector('.sd-shell-term');
    const xtermInput = shellTerm.querySelector('textarea') || shellTerm;
    xtermInput.focus();
    xtermInput.dispatchEvent(new linux.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(linux.drawer.isOpen()).toBe(true);

    // Pin hides backdrop even while open
    linux.doc.querySelector('[data-sd-action="pin"]').click();
    expect(linux.doc.querySelector('.sd-drawer').classList.contains('is-pinned')).toBe(true);
    expect(linux.doc.querySelector('.sd-drawer-backdrop').classList.contains('is-open')).toBe(false);
  });

  it('clamps .sd-resizer drag height to 200px..68dvh without dispatching window resize', async () => {
    const ctx = setupDrawer({ height: 800 }); // 68% = 544px
    const resizeListener = vi.fn();
    ctx.win.addEventListener('resize', resizeListener);

    await ctx.drawer.open('scratchpad');
    const drawerEl = ctx.doc.querySelector('.sd-drawer');
    const resizer = ctx.doc.querySelector('.sd-resizer');

    // Drag down way beyond 68dvh -> clamped to 544px
    resizer.dispatchEvent(new ctx.win.MouseEvent('mousedown', { clientY: 384, bubbles: true }));
    ctx.doc.dispatchEvent(new ctx.win.MouseEvent('mousemove', { clientY: 900, bubbles: true }));
    ctx.doc.dispatchEvent(new ctx.win.MouseEvent('mouseup', { clientY: 900, bubbles: true }));
    expect(parseInt(drawerEl.style.height, 10)).toBe(544);

    // Drag up way below 200px -> clamped to 200px
    resizer.dispatchEvent(new ctx.win.MouseEvent('mousedown', { clientY: 588, bubbles: true }));
    ctx.doc.dispatchEvent(new ctx.win.MouseEvent('mousemove', { clientY: 80, bubbles: true }));
    ctx.doc.dispatchEvent(new ctx.win.MouseEvent('mouseup', { clientY: 80, bubbles: true }));
    expect(parseInt(drawerEl.style.height, 10)).toBe(200);

    expect(resizeListener).not.toHaveBeenCalled();
  });

  it('supports Scratchpad scopes, pane-capture, zero-Enter prefill, and preserves focused textarea on status event', async () => {
    vi.useFakeTimers();
    const ctx = setupDrawer();
    await ctx.drawer.open('scratchpad');

    const textarea = ctx.doc.querySelector('.sd-note-textarea');
    expect(textarea.value).toBe('window initial note');

    // Capture 20 lines from active pane
    ctx.doc.querySelector('[data-sd-action="capture-pane"]').click();
    await vi.runAllTimersAsync();
    expect(ctx.focusedContextMock).toHaveBeenCalled();
    expect(ctx.apiCalls.get).toContain('/api/scratch-drawer/pane-capture?paneId=%251&lines=20');
    expect(textarea.value).toContain('> line-1\n> line-2');

    // Prefill active pane (never sends Enter)
    textarea.value = 'check status\nplease';
    textarea.selectionStart = 0;
    textarea.selectionEnd = textarea.value.length;
    ctx.doc.querySelector('[data-sd-action="prefill-note"]').click();
    await vi.runAllTimersAsync();
    const prefillCall = ctx.apiCalls.post.find((c) => c.path === '/api/agent-docs/prefill');
    expect(prefillCall).toBeTruthy();
    expect(prefillCall.body).toEqual({
      paneId: '%1',
      text: 'check status\nplease',
      serverInstance: 'inst-1',
    });

    // While textarea is focused and edited locally, incoming scratch-drawer-changed does NOT clobber it
    textarea.focus();
    textarea.value = 'unsaved local typing';
    textarea.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

    const nextServerState = makeInitialState({
      revision: 5,
      globalNote: { text: 'remote global updated', updatedAt: 500 },
      windowNotes: {
        'local::inst-1::@1': {
          serverId: 'local',
          instanceId: 'inst-1',
          windowId: '@1',
          sessionName: 'work',
          windowIndex: 0,
          windowName: 'editor',
          text: 'REMOTE OVERWRITE SHOULD NOT CLOBBER',
          updatedAt: 500,
        },
      },
    });
    ctx.setServerState(nextServerState);
    await ctx.drawer.handleStatusEvent({ type: 'scratch-drawer-changed', revision: 5 });
    expect(ctx.doc.querySelector('.sd-note-textarea').value).toBe('unsaved local typing');

    // Switching to global scope shows updated remote global note
    ctx.doc.querySelector('[data-sd-scope="global"]').click();
    await vi.runAllTimersAsync();
    expect(ctx.doc.querySelector('.sd-note-textarea').value).toBe('remote global updated');

    // Switching to prompts scope lists prompt queue & allows adding and prefilling
    ctx.doc.querySelector('[data-sd-scope="prompts"]').click();
    expect(ctx.doc.querySelector('.sd-prompt-text').value).toContain('Run all tests and summarize failures');
    const newPromptInput = ctx.doc.querySelector('.sd-prompt-new');
    newPromptInput.value = 'Inspect failing logs only';
    ctx.doc.querySelector('[data-sd-action="add-prompt"]').click();
    await vi.runAllTimersAsync();
    const promptTexts = [...ctx.doc.querySelectorAll('.sd-prompt-text')].map((n) => n.value);
    expect(promptTexts).toEqual(['Run all tests and summarize failures', 'Inspect failing logs only']);
  });

  it('runs Lookup synchronously via ScratchLookupEngine, debounces /api/scratch-hub/dict, and opens settings', async () => {
    vi.useFakeTimers();
    const ctx = setupDrawer();
    const settingsSpy = vi.spyOn(ctx.win.ScratchDrawerSettings, 'open').mockImplementation(() => {});

    await ctx.drawer.open('lookup');
    const input = ctx.doc.querySelector('.sd-lookup-input');

    // Synchronous math/chmod evaluation (no dict HTTP call)
    input.value = 'chmod 755';
    input.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(ctx.doc.querySelector('.sd-lookup-result').textContent).toContain('rwxr-xr-x');
    await vi.advanceTimersByTimeAsync(300);
    expect(ctx.apiCalls.get.some((u) => u.startsWith('/api/scratch-hub/dict'))).toBe(false);

    // English word debounces 220ms before calling /api/scratch-hub/dict?q=
    input.value = 'ephemeral';
    input.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    expect(ctx.apiCalls.get.some((u) => u.startsWith('/api/scratch-hub/dict'))).toBe(false);
    await vi.advanceTimersByTimeAsync(230);
    expect(ctx.apiCalls.get).toContain('/api/scratch-hub/dict?q=ephemeral');
    expect(ctx.doc.querySelector('.sd-lookup-result').textContent).toContain('短暂的，瞬态的');

    // "词典设置 →" button calls ScratchDrawerSettings.open()
    ctx.doc.querySelector('[data-sd-action="dict-settings"]').click();
    expect(settingsSpy).toHaveBeenCalledOnce();

    // Clicking a recent word chip re-opens lookup & queries dict
    const chips = [...ctx.doc.querySelectorAll('.sd-word-chip')];
    expect(chips.map((c) => c.textContent)).toEqual(['ephemeral', 'idempotent']);
    chips[1].click();
    await vi.advanceTimersByTimeAsync(10);
    expect(input.value).toBe('idempotent');
    expect(ctx.apiCalls.get).toContain('/api/scratch-hub/dict?q=idempotent');
  });

  it('lazily mounts Quick Shell xterm, preserves pane with visibility:false, handles 409 busy, and degrades cleanly on basic SSH hosts', async () => {
    const ctx = setupDrawer();
    // Opening Scratchpad does NOT call /api/scratch-drawer/shell
    await ctx.drawer.open('scratchpad');
    expect(ctx.apiCalls.post.some((c) => c.path.endsWith('/api/scratch-drawer/shell'))).toBe(false);

    // Switching to shell tab lazily ensures _scratch & connects /ws/pane-stream
    await ctx.drawer.open('shell');
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.apiCalls.post.some((c) => c.path.endsWith('/api/scratch-drawer/shell'))).toBe(true);
    expect(ctx.sockets).toHaveLength(1);
    expect(ctx.sockets[0].url).toContain('/ws/pane-stream/%2599?protocol=1&instanceId=inst-1&sessionId=%2499&windowId=%4099');

    // Decodes base64 output & forwards terminal input
    ctx.sockets[0].emitMessage({ type: 'output', encoding: 'base64', data: Buffer.from('hello-shell').toString('base64') });
    expect(ctx.createdTerms[0].write).toHaveBeenCalledWith('hello-shell');
    ctx.createdTerms[0].emitData('ls\r');
    expect(ctx.sockets[0].sent).toContainEqual({ type: 'input', data: 'ls\r' });

    // Closing drawer sends visibility:false without closing socket or killing pane
    ctx.drawer.close();
    expect(ctx.sockets[0].sent).toContainEqual({ type: 'visibility', visible: false });
    expect(ctx.sockets[0].readyState).toBe(1);

    // 409 SCRATCH_SHELL_BUSY shows non-destructive notice + fallback prefill action
    ctx.setBusyRun(true);
    await ctx.drawer.runCommand('git diff');
    expect(ctx.toasts.some((t) => t.msg.includes('忙') || t.msg.includes('复制模式'))).toBe(true);
    const fallbackPrefillBtn = ctx.doc.querySelector('[data-sd-action="busy-prefill"]');
    expect(fallbackPrefillBtn).not.toBeNull();
    fallbackPrefillBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    const prefillCall = ctx.apiCalls.post.find((c) => c.path === '/api/agent-docs/prefill');
    expect(prefillCall.body.text).toBe('git diff');

    // Basic SSH host shows clean static notice without calling /api/scratch-drawer/shell
    activeDom.window.close();
    const sshCtx = setupDrawer({
      serverId: 'remote-1',
      workspace: { serverId: 'remote-1', provider: 'ssh', sessions: [] },
      health: { state: 'online', node: { installed: false } },
    });
    await sshCtx.drawer.open('shell');
    expect(sshCtx.apiCalls.post.some((c) => c.path.includes('/api/scratch-drawer/shell'))).toBe(false);
    expect(sshCtx.doc.querySelector('.sd-shell-notice').textContent).toContain('SSH');
  });

  it('expands {{port}} template variables in Snippets, captures tmux-buffer into Clip Ring, and queues offline edits in localStorage', async () => {
    const ctx = setupDrawer();
    await ctx.drawer.open('clips');

    // Snippet with {{port}} placeholder expands variable before running
    const varInput = ctx.doc.querySelector('[data-sd-snippet-id="sn_ports"] [data-sd-var="port"]');
    expect(varInput).not.toBeNull();
    varInput.value = '8080';
    varInput.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    ctx.doc.querySelector('[data-sd-snippet-id="sn_ports"] [data-sd-action="snippet-run"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const runCall = ctx.apiCalls.post.find((c) => c.path.endsWith('/api/scratch-drawer/shell/run'));
    expect(runCall.body.command).toBe('lsof -nP -iTCP:8080 -sTCP:LISTEN');

    // Capture tmux buffer into Clip Ring via clipOps
    ctx.doc.querySelector('[data-sd-action="capture-tmux-buffer"]').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.apiCalls.get).toContain('/api/files/tmux-buffer');
    const clipPut = ctx.apiCalls.put.find((c) => Array.isArray(c.body.clipOps));
    expect(clipPut).toBeTruthy();
    expect(clipPut.body.clipOps[0]).toMatchObject({
      op: 'upsert',
      item: expect.objectContaining({ text: 'tmux pasted buffer text' }),
    });

    // Offline buffering in localStorage when PUT fails + replay on status reconnect
    ctx.setFailPut(true);
    await ctx.drawer.open('scratchpad');
    ctx.doc.querySelector('[data-sd-scope="global"]').click();
    const textarea = ctx.doc.querySelector('.sd-note-textarea');
    textarea.value = 'offline edit preserved';
    textarea.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 450));
    expect(ctx.doc.querySelector('.sd-sync-status').textContent).toContain('离线暂存');
    expect(ctx.win.localStorage.getItem('anymux_scratch_outbox_v1')).toContain('offline edit preserved');

    // Reconnect replays queued edits
    ctx.setFailPut(false);
    await ctx.drawer.onStatusReconnect('local');
    expect(ctx.getServerState().globalNote.text).toBe('offline edit preserved');
    expect(ctx.doc.querySelector('.sd-sync-status').textContent).toContain('已保存');
  });

  it('renders user notes, snippets, and clips XSS-safely without executing HTML', async () => {
    const ctx = setupDrawer({
      initialState: makeInitialState({
        snippets: [{
          id: 'sn_xss',
          title: '<img src=x onerror="window.__xss=1">',
          text: '<script>window.__xss=2</script>',
          tags: ['<b>tag</b>'],
          useCount: 0,
          pinned: false,
        }],
        clipRing: [{
          id: 'cl_xss',
          text: '<svg onload="window.__xss=3">',
          from: '<script>bad</script>',
          pinned: false,
        }],
      }),
    });
    await ctx.drawer.open('clips');
    expect(ctx.doc.querySelectorAll('.sd-drawer img, .sd-drawer script')).toHaveLength(0);
    expect(ctx.win.__xss).toBeUndefined();
    expect(ctx.doc.querySelector('.sd-drawer').textContent).toContain('<img src=x onerror="window.__xss=1">');
  });

  it('wires StatusSocket scratch-drawer-changed and reconnect in app.js, toggles translucent, and auto-bumps shell height >= 240px', async () => {
    const app = readFileSync('plugins/ui/client/js/app.js', 'utf8');
    const source = app.slice(app.indexOf('class StatusSocket {'), app.indexOf('var statusSocket ='));
    const sockets = [];
    class Socket { constructor(url) { this.url = url; sockets.push(this); } }
    const scratchMock = {
      onStatusReconnect: vi.fn(),
      handleStatusEvent: vi.fn(),
    };
    const StatusSocket = new Function(
      'WebSocket', 'Api', 'Auth', 'location', 'document', 'PanelSlots', 'ScratchDrawer',
      source + '; return StatusSocket;',
    )(
      Socket,
      { activeServerId: () => 'local', activeUrl: (p) => p },
      { wsTokenParam: () => '' },
      { protocol: 'https:', host: 'panel.test' },
      { visibilityState: 'visible' },
      { openers: { get: () => null } },
      scratchMock,
    );
    new StatusSocket().connect();
    sockets[0].onopen();
    expect(scratchMock.onStatusReconnect).toHaveBeenCalledWith('local');
    sockets[0].onmessage({ data: JSON.stringify({ type: 'scratch-drawer-changed', revision: 7 }) });
    expect(scratchMock.handleStatusEvent).toHaveBeenCalledWith({
      type: 'scratch-drawer-changed',
      revision: 7,
      serverId: 'local',
    });

    const ctx = setupDrawer({
      initialState: makeInitialState({
        prefs: { activeTab: 'scratchpad', scope: 'window', height: 210, translucent: false, pinned: false, followCwd: true },
      }),
    });
    await ctx.drawer.open('scratchpad');
    expect(parseInt(ctx.doc.querySelector('.sd-drawer').style.height, 10)).toBe(210);

    await ctx.drawer.open('shell');
    expect(parseInt(ctx.doc.querySelector('.sd-drawer').style.height, 10)).toBeGreaterThanOrEqual(240);

    ctx.doc.querySelector('[data-sd-action="translucent"]').click();
    expect(ctx.doc.querySelector('.sd-drawer').classList.contains('is-translucent')).toBe(true);
  });

  it('generates stable client IDs for offline prompts, snippets, and clips and enforces 32 KiB clip limit', async () => {
    const ctx = setupDrawer({ failPut: true });

    // Offline prompt creation + immediate deletion using client ID
    await ctx.drawer.open('scratchpad', { scope: 'prompts' });
    const pIn = ctx.doc.querySelector('.sd-prompt-new');
    pIn.value = 'offline prompt item';
    ctx.doc.querySelector('[data-sd-action="add-prompt"]').click();
    await new Promise((r) => setTimeout(r, 10));

    const promptCards = [...ctx.doc.querySelectorAll('.sd-prompt-item')];
    const newPromptCard = promptCards.find((el) => el.querySelector('.sd-prompt-text').value === 'offline prompt item');
    expect(newPromptCard).toBeTruthy();
    const promptId = newPromptCard.dataset.sdPromptId;
    expect(promptId).toMatch(/^pr_/);

    newPromptCard.querySelector('.sd-btn.is-danger').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.doc.querySelector(`[data-sd-prompt-id="${promptId}"]`)).toBeNull();
    const boxAfterPromptDel = JSON.parse(ctx.win.localStorage.getItem('anymux_scratch_outbox_v1'));
    expect(boxAfterPromptDel.promptOps).toContainEqual({ op: 'delete', id: promptId });

    // Offline snippet creation + deletion using client ID
    await ctx.drawer.open('clips');
    ctx.doc.querySelector('[data-sd-action="new-snippet"]').click();
    const snForm = ctx.doc.querySelector('.sd-snippet-form');
    snForm.querySelector('[data-sd-sn-field="title"]').value = 'Offline Snippet';
    snForm.querySelector('[data-sd-sn-field="text"]').value = 'uname -a';
    snForm.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));

    const snCard = [...ctx.doc.querySelectorAll('[data-sd-snippet-id]')].find((c) => c.textContent.includes('Offline Snippet'));
    expect(snCard).toBeTruthy();
    expect(snCard.dataset.sdSnippetId).toMatch(/^sn_/);
    const snId = snCard.dataset.sdSnippetId;
    snCard.querySelector('.sd-btn.is-danger').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.doc.querySelector(`[data-sd-snippet-id="${snId}"]`)).toBeNull();

    // 32 KiB guard on add-clip input
    const clipIn = ctx.doc.querySelector('.sd-clip-add .sd-input');
    clipIn.value = 'x'.repeat(33 * 1024);
    ctx.doc.querySelector('[data-sd-action="add-clip"]').click();
    expect(ctx.toasts.some((t) => t.msg.includes('32 KiB'))).toBe(true);
    expect(clipIn.value.length).toBe(33 * 1024);

    // Offline valid clip creation + pin + delete using client ID
    clipIn.value = 'offline clip text';
    ctx.doc.querySelector('[data-sd-action="add-clip"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const clCard = [...ctx.doc.querySelectorAll('[data-sd-clip-id]')].find((c) => c.textContent.includes('offline clip text'));
    expect(clCard).toBeTruthy();
    const clId = clCard.dataset.sdClipId;
    expect(clId).toMatch(/^cl_/);

    clCard.querySelector('.sd-btn.is-danger').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.doc.querySelector(`[data-sd-clip-id="${clId}"]`)).toBeNull();
    const boxFinal = JSON.parse(ctx.win.localStorage.getItem('anymux_scratch_outbox_v1'));
    expect(boxFinal.clipOps).toContainEqual({ op: 'delete', id: clId });

    // capture-tmux-buffer emits client-generated cl_ ID
    ctx.setFailPut(false);
    await ctx.drawer.onStatusReconnect('local');
    ctx.doc.querySelector('[data-sd-action="capture-tmux-buffer"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const bufPut = ctx.apiCalls.put.find((c) => Array.isArray(c.body.clipOps)
      && c.body.clipOps.some((o) => o.item && o.item.text === 'tmux pasted buffer text'));
    expect(bufPut.body.clipOps[0].item.id).toMatch(/^cl_/);
  });

  it('replays pending outbox list ops over remote state, enforces revision monotonicity, and drops non-retryable 4xx batches without stalling', async () => {
    vi.useFakeTimers();
    const ctx = setupDrawer();
    await ctx.drawer.open('clips');

    // Go offline and queue clip, snippet, recentWord, and prompt ops
    ctx.setFailPut(true);
    ctx.doc.querySelector('.sd-clip-add .sd-input').value = 'queued offline clip';
    ctx.doc.querySelector('[data-sd-action="add-clip"]').click();
    await vi.runAllTimersAsync();

    await ctx.drawer.open('lookup');
    const lookupIn = ctx.doc.querySelector('.sd-lookup-input');
    lookupIn.value = 'ephemeral';
    lookupIn.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(250);

    // Incoming scratch-drawer-changed arrives while offline edits are still queued
    const serverSnapshot = makeInitialState({ revision: 12 });
    ctx.setServerState(serverSnapshot);
    await ctx.drawer.handleStatusEvent({ type: 'scratch-drawer-changed', revision: 12 });

    await ctx.drawer.open('clips');
    expect(ctx.doc.querySelector('.sd-drawer').textContent).toContain('queued offline clip');
    await ctx.drawer.open('lookup');
    expect([...ctx.doc.querySelectorAll('.sd-word-chip')].map((c) => c.textContent)).toContain('ephemeral');

    // Stale lower revision from GET is ignored once server revision 12 is already synced
    ctx.setServerState(makeInitialState({
      revision: 8,
      clipRing: [{ id: 'cl_stale', text: 'STALE CLIP FROM OLD REVISION', from: '本机', pinned: false }],
    }));
    await ctx.drawer.handleStatusEvent({ type: 'scratch-drawer-changed', revision: 15 });
    await ctx.drawer.open('clips');
    expect(ctx.doc.querySelector('.sd-drawer').textContent).not.toContain('STALE CLIP FROM OLD REVISION');

    // Non-retryable 400 validation error drops invalid batch & clears stall so next valid batch succeeds
    ctx.setServerState(makeInitialState({ revision: 12 }));
    ctx.setFailPut(false);
    let rejectOnceWith400 = true;
    const origPut = ctx.win.Api.put;
    ctx.win.Api.put = vi.fn(async (path, body) => {
      if (path === '/api/scratch-hub/state' && rejectOnceWith400) {
        rejectOnceWith400 = false;
        const err = new Error('Validation failed');
        err.status = 400;
        throw err;
      }
      return origPut(path, body);
    });

    await ctx.drawer.open('scratchpad');
    ctx.doc.querySelector('[data-sd-scope="global"]').click();
    const ta = ctx.doc.querySelector('.sd-note-textarea');
    ta.value = 'invalid-once edit';
    ta.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(450);

    expect(ctx.toasts.some((t) => t.msg.includes('校验失败'))).toBe(true);
    expect(ctx.doc.querySelector('.sd-sync-status').textContent).toContain('已保存');

    ta.value = 'valid follow-up edit';
    ta.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(450);
    expect(ctx.getServerState().globalNote.text).toBe('valid follow-up edit');
  });

  it('cancels prompt debounce timers on delete/sent/reorder and captures window note context synchronously without clobbering sibling windows', async () => {
    vi.useFakeTimers();
    const ctx = setupDrawer({
      workspace: {
        serverId: 'local',
        instanceId: 'inst-1',
        provider: 'tmux',
        sessions: [{
          id: '$1',
          name: 'work',
          windows: [
            { id: '@1', index: 0, name: 'win1', panes: [{ id: '%1', command: 'zsh', active: true }] },
            { id: '@2', index: 1, name: 'win2', panes: [{ id: '%2', command: 'zsh', active: true }] },
          ],
        }],
      },
      initialState: makeInitialState({
        promptQueue: [
          { id: 'pr_1', text: 'first prompt', sent: false, createdAt: 10, updatedAt: 10 },
          { id: 'pr_2', text: 'second prompt', sent: false, createdAt: 20, updatedAt: 20 },
        ],
      }),
    });

    // 1. Prompt edit + immediate delete must remove item from DOM and never resurrect after 400ms
    await ctx.drawer.open('scratchpad', { scope: 'prompts' });
    const firstCard = ctx.doc.querySelector('[data-sd-prompt-id="pr_1"]');
    const firstTa = firstCard.querySelector('.sd-prompt-text');
    firstTa.focus();
    firstTa.value = 'edited then deleted';
    firstTa.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

    firstCard.querySelector('.sd-btn.is-danger').click();
    expect(ctx.doc.querySelector('[data-sd-prompt-id="pr_1"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(ctx.getServerState().promptQueue.some((p) => p.id === 'pr_1')).toBe(false);
    expect(ctx.doc.querySelector('[data-sd-prompt-id="pr_1"]')).toBeNull();

    // 2. Prompt edit + immediate checkbox sent must flush edited text alongside sent:true
    const secondCard = ctx.doc.querySelector('[data-sd-prompt-id="pr_2"]');
    const secondTa = secondCard.querySelector('.sd-prompt-text');
    secondTa.focus();
    secondTa.value = 'second prompt updated';
    secondTa.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    const sentCb = secondCard.querySelector('input[type="checkbox"]');
    sentCb.checked = true;
    sentCb.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(ctx.getServerState().promptQueue.find((p) => p.id === 'pr_2')).toMatchObject({
      text: 'second prompt updated',
      sent: true,
    });

    // 2b. Add another prompt, edit it, and reorder immediately within 400ms -> flushes text alongside reorder
    ctx.doc.querySelector('.sd-prompt-new').value = 'third prompt';
    ctx.doc.querySelector('[data-sd-action="add-prompt"]').click();
    await vi.advanceTimersByTimeAsync(20);
    const cardsAfterAdd = [...ctx.doc.querySelectorAll('.sd-prompt-item')];
    const thirdCard = cardsAfterAdd[cardsAfterAdd.length - 1];
    const thirdTa = thirdCard.querySelector('.sd-prompt-text');
    thirdTa.focus();
    thirdTa.value = 'third prompt edited';
    thirdTa.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    thirdCard.querySelector('[aria-label="上移"]').click();
    await vi.advanceTimersByTimeAsync(20);
    expect(ctx.getServerState().promptQueue.map((p) => p.text)).toEqual(['third prompt edited', 'second prompt updated']);

    // 3. Window note captures window @1 synchronously at input time even if switching to @2 + global within 400ms
    ctx.doc.querySelector('[data-sd-scope="window"]').click();
    await vi.runAllTimersAsync();
    const noteTa = ctx.doc.querySelector('.sd-note-textarea');
    noteTa.focus();
    noteTa.value = 'typed on window 1';
    noteTa.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

    // Immediately switch active window to @2 AND scope to global before 400ms debounce fires
    ctx.win.TerminalTarget.windowId = '@2';
    ctx.win.Blocks.ui.selectedContext = () => ({
      serverId: 'local',
      sessionId: '$1',
      windowId: '@2',
      paneId: '%2',
      instanceId: 'inst-1',
      onTerminal: true,
    });
    ctx.doc.querySelector('[data-sd-scope="global"]').click();

    // Incoming remote update for @2 arrives before timer fires; scope stays 'global' and @2 updates cleanly
    const nextRemote = makeInitialState({
      revision: 9,
      prefs: { activeTab: 'scratchpad', scope: 'window', height: 340, translucent: false, pinned: false, followCwd: true },
      windowNotes: {
        'local::inst-1::@1': { serverId: 'local', instanceId: 'inst-1', windowId: '@1', text: 'old win1', updatedAt: 50 },
        'local::inst-1::@2': { serverId: 'local', instanceId: 'inst-1', windowId: '@2', text: 'remote win2 update', updatedAt: 900 },
      },
    });
    ctx.setServerState(nextRemote);
    await ctx.drawer.handleStatusEvent({ type: 'scratch-drawer-changed', revision: 9 });
    expect(ctx.doc.querySelector('[data-sd-scope="global"]').classList.contains('is-active')).toBe(true);

    // Let @1's timer fire: must save to @1 (never @2!)
    await vi.advanceTimersByTimeAsync(450);
    expect(ctx.getServerState().windowNotes['local::inst-1::@1'].text).toBe('typed on window 1');
    expect(ctx.getServerState().windowNotes['local::inst-1::@2'].text).toBe('remote win2 update');

    // Switching back to window @2 shows remote win2 update
    ctx.doc.querySelector('[data-sd-scope="window"]').click();
    await vi.runAllTimersAsync();
    expect(ctx.doc.querySelector('.sd-note-textarea').value).toBe('remote win2 update');
  });

  it('disposes old Quick Shell Terminal on reconnect, focuses lazily on mount, scopes TextDecoder per connection, and surfaces disconnect recovery', async () => {
    const ctx = setupDrawer();
    await ctx.drawer.open('shell');
    await new Promise((r) => setTimeout(r, 10));

    expect(ctx.createdTerms).toHaveLength(1);
    expect(ctx.createdTerms[0].focus).toHaveBeenCalled();
    expect(ctx.sockets).toHaveLength(1);

    // Emit incomplete UTF-8 lead byte on old socket, then drop connection unexpectedly
    const firstSock = ctx.sockets[0];
    firstSock.emitMessage({ type: 'output', encoding: 'base64', data: Buffer.from([0xe4]).toString('base64') });
    firstSock.readyState = 3;
    firstSock.onclose({ code: 1006 });

    const banner = ctx.doc.querySelector('.sd-shell-disconnect-banner');
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain('断开');

    // Click reconnect: old Terminal is disposed before creating new Terminal + WebSocket
    ctx.doc.querySelector('[data-sd-action="shell-reconnect"]').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.createdTerms[0].dispose).toHaveBeenCalledOnce();
    expect(ctx.createdTerms).toHaveLength(2);
    expect(ctx.sockets).toHaveLength(2);
    expect(banner.hidden).toBe(true);

    // Old socket firing late close/error must NOT clobber the active socket or re-show banner
    firstSock.onclose({ code: 1006 });
    expect(banner.hidden).toBe(true);

    // Fresh connection has its own clean TextDecoder (ASCII/UTF-8 starts cleanly without U+FFFD from old 0xe4 byte)
    ctx.sockets[1].emitMessage({ type: 'output', encoding: 'base64', data: Buffer.from('ok').toString('base64') });
    expect(ctx.createdTerms[1].write).toHaveBeenCalledWith('ok');
  });

  it('does not self-abort when Quick Shell is triggered concurrently while POST /api/scratch-drawer/shell is pending', async () => {
    const ctx = setupDrawer();
    await ctx.drawer.open('scratchpad');

    let resolveShell;
    const origPost = ctx.win.Api.post;
    let shellPostCount = 0;
    ctx.win.Api.post = vi.fn((path, body) => {
      if (path.endsWith('/api/scratch-drawer/shell')) {
        shellPostCount += 1;
        return new Promise((resolve) => {
          resolveShell = () => resolve({
            instanceId: 'inst-1',
            sessionId: '$99',
            windowId: '@99',
            paneId: '%99',
            cwd: '/tmp/proj',
          });
        });
      }
      return origPost(path, body);
    });

    const p1 = ctx.drawer.open('shell');
    await Promise.resolve();
    // Second trigger (e.g. clicking 临时命令 tab again while provisioning is in flight)
    ctx.doc.querySelector('[data-sd-tab="shell"]').click();
    const p2 = ctx.drawer.open('shell');
    await Promise.resolve();

    expect(shellPostCount).toBe(1);
    expect(ctx.createdTerms).toHaveLength(0);

    resolveShell();
    const [info1, info2] = await Promise.all([p1, p2]);
    await new Promise((r) => setTimeout(r, 10));

    expect(info1).toMatchObject({ paneId: '%99' });
    expect(info2).toMatchObject({ paneId: '%99' });
    expect(ctx.createdTerms).toHaveLength(1);
    expect(ctx.sockets).toHaveLength(1);
    expect(ctx.doc.querySelector('.sd-shell-term .xterm')).not.toBeNull();
  });

  it('preserves persisted recentWords on cold-start openLookup() when /dict resolves before /state and guards offline state load failures', async () => {
    const ctx = setupDrawer({
      initialState: makeInitialState({
        recentWords: ['idempotent', 'reconcile'],
      }),
    });

    let resolveStateGet;
    const origGet = ctx.win.Api.get;
    ctx.win.Api.get = vi.fn((path) => {
      if (path === '/api/scratch-hub/state') {
        return new Promise((resolve) => {
          resolveStateGet = () => resolve(JSON.parse(JSON.stringify(ctx.getServerState())));
        });
      }
      return origGet(path);
    });

    const lookupPromise = ctx.drawer.openLookup('ephemeral');
    await new Promise((r) => setTimeout(r, 0));

    // /dict resolved before /state — must NOT wipe server recentWords with PUT { recentWords: ['ephemeral'] }
    expect(ctx.apiCalls.put.some((c) => Array.isArray(c.body.recentWords))).toBe(false);
    expect(ctx.getServerState().recentWords).toEqual(['idempotent', 'reconcile']);

    resolveStateGet();
    await lookupPromise;
    await new Promise((r) => setTimeout(r, 10));

    expect(ctx.getServerState().recentWords).toEqual(['ephemeral', 'idempotent', 'reconcile']);
    expect([...ctx.doc.querySelectorAll('.sd-word-chip')].map((c) => c.textContent)).toEqual([
      'ephemeral',
      'idempotent',
      'reconcile',
    ]);

    // Cold-start openLookup() with 12 words deduplicates case-insensitively and caps at 12
    activeDom.window.close();
    const fullWords = ['w1', 'w2', 'Ephemeral', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10', 'w11', 'w12'];
    const capCtx = setupDrawer({
      initialState: makeInitialState({ recentWords: fullWords }),
    });
    let resolveCapState;
    const origCapGet = capCtx.win.Api.get;
    capCtx.win.Api.get = vi.fn((path) => {
      if (path === '/api/scratch-hub/state') {
        return new Promise((resolve) => {
          resolveCapState = () => resolve(JSON.parse(JSON.stringify(capCtx.getServerState())));
        });
      }
      return origCapGet(path);
    });
    const capPromise = capCtx.drawer.openLookup('ephemeral');
    await new Promise((r) => setTimeout(r, 0));
    resolveCapState();
    await capPromise;
    await new Promise((r) => setTimeout(r, 10));
    expect(capCtx.getServerState().recentWords).toEqual([
      'ephemeral', 'w1', 'w2', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10', 'w11', 'w12',
    ]);
    await capCtx.drawer.openLookup('extra');
    await new Promise((r) => setTimeout(r, 10));
    expect(capCtx.getServerState().recentWords).toHaveLength(12);
    expect(capCtx.getServerState().recentWords[0]).toBe('extra');
    expect(capCtx.getServerState().recentWords).not.toContain('w12');

    // Offline /state failure must not enqueue a truncated recentWords patch that would clobber server data
    activeDom.window.close();
    const offlineCtx = setupDrawer({
      failPut: true,
      initialState: makeInitialState({
        recentWords: ['persisted-offline'],
      }),
    });
    const origOfflineGet = offlineCtx.win.Api.get;
    offlineCtx.win.Api.get = vi.fn((path) => {
      if (path === '/api/scratch-hub/state') {
        return Promise.reject(new Error('Network offline'));
      }
      return origOfflineGet(path);
    });

    await offlineCtx.drawer.openLookup('ephemeral');
    await new Promise((r) => setTimeout(r, 10));

    expect(offlineCtx.apiCalls.put.some((c) => Array.isArray(c.body.recentWords))).toBe(false);
    const outboxRaw = offlineCtx.win.localStorage.getItem('anymux_scratch_outbox_v1');
    const outboxParsed = outboxRaw ? JSON.parse(outboxRaw) : {};
    expect(outboxParsed.recentWords).toBeFalsy();
    expect([...offlineCtx.doc.querySelectorAll('.sd-word-chip')].map((c) => c.textContent)).toContain('ephemeral');
  });

  it('refreshes pinned Scratchpad on same-server window switches and route changes, flushes old edits safely, and avoids cross-window overwrites', async () => {
    vi.useFakeTimers();
    const ctx = setupDrawer({
      workspace: {
        serverId: 'local',
        instanceId: 'inst-1',
        provider: 'tmux',
        sessions: [{
          id: '$1',
          name: 'work',
          windows: [
            { id: '@1', index: 0, name: 'win1', panes: [{ id: '%1', command: 'zsh', active: true }] },
            { id: '@2', index: 1, name: 'win2', panes: [{ id: '%2', command: 'zsh', active: true }] },
          ],
        }],
      },
      initialState: makeInitialState({
        prefs: { activeTab: 'scratchpad', scope: 'window', height: 340, translucent: false, pinned: true, followCwd: true },
        windowNotes: {
          'local::inst-1::@1': {
            serverId: 'local',
            instanceId: 'inst-1',
            windowId: '@1',
            sessionName: 'work',
            windowIndex: 0,
            windowName: 'win1',
            text: 'note one',
            updatedAt: 100,
          },
          'local::inst-1::@2': {
            serverId: 'local',
            instanceId: 'inst-1',
            windowId: '@2',
            sessionName: 'work',
            windowIndex: 1,
            windowName: 'win2',
            text: 'note two',
            updatedAt: 100,
          },
        },
      }),
    });

    // Simulate real blocks-kit selectedContext() (which omits windowId/sessionId on terminal route)
    ctx.win.Blocks.ui.selectedContext = () => {
      const st = ctx.win.Store.getState();
      const route = st && st.route;
      return {
        serverId: ctx.win.TerminalTarget.serverId,
        paneId: route && route.params && route.params.paneId ? route.params.paneId : '%1',
        onTerminal: !route || route.name === 'terminal',
      };
    };

    await ctx.drawer.open('scratchpad');
    const textarea = ctx.doc.querySelector('.sd-note-textarea');
    expect(textarea.value).toBe('note one');
    expect(ctx.doc.querySelector('.sd-meta-chip').textContent).toContain('win1');

    // Type into @1 (pending 400ms debounce) then switch on SAME server to @2 via Store.setRoute
    textarea.focus();
    textarea.value = 'edited win1 before switch';
    textarea.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

    ctx.win.Store.setRoute({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$1', windowId: '@2', paneId: '%2' },
    });
    ctx.win.TerminalTarget.sessionId = '$1';
    ctx.win.TerminalTarget.windowId = '@2';
    await vi.advanceTimersByTimeAsync(10);

    // @1 pending edit flushed cleanly to @1, @2 note untouched, UI refreshed to @2
    expect(ctx.getServerState().windowNotes['local::inst-1::@1'].text).toBe('edited win1 before switch');
    expect(ctx.getServerState().windowNotes['local::inst-1::@2'].text).toBe('note two');
    expect(textarea.value).toBe('note two');
    expect(ctx.doc.querySelector('.sd-meta-chip').textContent).toContain('win2');

    // Unrelated Store updates (e.g. metrics polling) must NOT overwrite focused typing or re-render noisily
    textarea.focus();
    textarea.value = 'typing on win2';
    ctx.win.Store.setMetrics('local', { cpu: 25 });
    expect(textarea.value).toBe('typing on win2');

    // Even if active context shifts before re-render, typing still saves against the bound rendered window (@2)
    ctx.win.Blocks.ui.selectedContext = () => ({
      serverId: 'local',
      sessionId: '$1',
      windowId: '@1',
      paneId: '%1',
      instanceId: 'inst-1',
      onTerminal: true,
    });
    ctx.win.TerminalTarget.windowId = '@1';
    textarea.value = 'bound to win2 only';
    textarea.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(450);

    expect(ctx.getServerState().windowNotes['local::inst-1::@2'].text).toBe('bound to win2 only');
    expect(ctx.getServerState().windowNotes['local::inst-1::@1'].text).toBe('edited win1 before switch');

    // terminal-views-changed refreshes to the newly active window (@1)
    ctx.win.dispatchEvent(new ctx.win.CustomEvent('terminal-views-changed'));
    await vi.advanceTimersByTimeAsync(10);
    expect(textarea.value).toBe('edited win1 before switch');
    expect(ctx.doc.querySelector('.sd-meta-chip').textContent).toContain('win1');

    // hashchange refreshes to @2
    ctx.win.Blocks.ui.selectedContext = () => ({
      serverId: 'local',
      sessionId: '$1',
      windowId: '@2',
      paneId: '%2',
      instanceId: 'inst-1',
      onTerminal: true,
    });
    ctx.win.TerminalTarget.windowId = '@2';
    ctx.win.dispatchEvent(new ctx.win.Event('hashchange'));
    await vi.advanceTimersByTimeAsync(10);
    expect(textarea.value).toBe('bound to win2 only');
    expect(ctx.doc.querySelector('.sd-meta-chip').textContent).toContain('win2');

    // Switching server via Store.setRoute while Quick Shell tab is active reconnects shell for the new server
    ctx.win.Store.setWorkspace('remote-1', {
      serverId: 'remote-1',
      instanceId: 'inst-r1',
      provider: 'tmux',
      sessions: [{ id: '$9', name: 'prod', windows: [{ id: '@9', index: 0, name: 'logs', panes: [{ id: '%9', command: 'bash', active: true }] }] }],
    });
    await ctx.drawer.open('shell');
    await vi.advanceTimersByTimeAsync(10);
    expect(ctx.apiCalls.post.some((c) => c.path === '/api/scratch-drawer/shell')).toBe(true);

    ctx.win.TerminalTarget.serverId = 'remote-1';
    ctx.win.TerminalTarget.sessionId = '$9';
    ctx.win.TerminalTarget.windowId = '@9';
    ctx.win.Blocks.ui.selectedContext = () => ({
      serverId: 'remote-1',
      sessionId: '$9',
      windowId: '@9',
      paneId: '%9',
      instanceId: 'inst-r1',
      onTerminal: true,
    });
    ctx.win.Store.setRoute({
      name: 'terminal',
      params: { serverId: 'remote-1', sessionId: '$9', windowId: '@9', paneId: '%9' },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(ctx.apiCalls.post.some((c) => c.path === '/n/remote-1/api/scratch-drawer/shell')).toBe(true);
  });

  it('falls back from window scope to global scope when appending without an active windowId (#/servers or #/settings)', async () => {
    const ctx = setupDrawer({
      initialState: makeInitialState({
        prefs: { activeTab: 'clips', scope: 'prompts', height: 340, translucent: false, pinned: false, followCwd: true },
        globalNote: { text: 'global base', updatedAt: 100 },
      }),
    });

    // Navigate to #/settings (no terminal window active even if TerminalTarget kept stale windowId)
    ctx.win.Store.setRoute({ name: 'settings', params: {} });
    await ctx.drawer.open('clips');

    // From prompts scope on #/settings, Clip Ring "转入随手记" must fall back to global and persist
    const toNoteBtn = [...ctx.doc.querySelectorAll('[data-sd-clip-id="cl_1"] button')]
      .find((b) => b.textContent === '转入随手记');
    toNoteBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(ctx.getServerState().prefs.scope).toBe('global');
    expect(ctx.getServerState().globalNote.text).toBe('global base\n\ncopied snippet 1');
    expect(ctx.doc.querySelector('[data-sd-scope="global"]').classList.contains('is-active')).toBe(true);
    expect(ctx.doc.querySelector('.sd-note-textarea').disabled).toBe(false);
    expect(ctx.doc.querySelector('.sd-note-textarea').value).toBe('global base\n\ncopied snippet 1');

    // Switch back to window scope while on #/servers, then capture shell output -> must fall back to global and persist
    ctx.win.Store.setRoute({ name: 'servers', params: {} });
    ctx.doc.querySelector('[data-sd-scope="window"]').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.doc.querySelector('.sd-note-textarea').disabled).toBe(true);

    await ctx.drawer.open('shell');
    await new Promise((r) => setTimeout(r, 10));
    ctx.doc.querySelector('[data-sd-action="shell-to-note"]').click();
    await new Promise((r) => setTimeout(r, 10));

    expect(ctx.getServerState().prefs.scope).toBe('global');
    expect(ctx.getServerState().globalNote.text).toContain('line-1\nline-2');
    expect(ctx.doc.querySelector('.sd-note-textarea').disabled).toBe(false);
  });

  it('does not let capture-phase Escape close the drawer when any blocking modal, dialog, menu, or popover is open', async () => {
    const ctx = setupDrawer();
    await ctx.drawer.open('scratchpad');

    const blockingSpecs = [
      () => {
        const el = ctx.doc.createElement('dialog');
        el.setAttribute('open', '');
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.setAttribute('aria-modal', 'true');
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'fp-overlay';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'fp-dock fp-side-maximized';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'fp-menu';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'fp-colfilter-pop';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'fp-share-overlay';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'seam-context-menu';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'context-menu';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'pane-git-popover';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'notification-panel';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.id = 'ms-server-popover';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.id = 'ms-rail-radar-popover';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.id = 'ms-sidebar-context-menu';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'lp-view-popover';
        return el;
      },
      () => {
        const el = ctx.doc.createElement('div');
        el.className = 'am-roster-popover';
        return el;
      },
    ];

    for (const createEl of blockingSpecs) {
      const node = createEl();
      ctx.doc.body.appendChild(node);
      let bubbleReceived = false;
      const onBubble = (e) => {
        if (e.key === 'Escape') bubbleReceived = true;
      };
      ctx.doc.addEventListener('keydown', onBubble);
      ctx.doc.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      ctx.doc.removeEventListener('keydown', onBubble);
      node.remove();
      expect(ctx.drawer.isOpen()).toBe(true);
      expect(bubbleReceived).toBe(true);
    }

    // Hidden popovers and docked non-maximized .fp-dock must NOT block drawer Esc
    const docked = ctx.doc.createElement('div');
    docked.className = 'fp-overlay fp-dock';
    const hiddenPopover = ctx.doc.createElement('div');
    hiddenPopover.className = 'lp-view-popover';
    hiddenPopover.hidden = true;
    ctx.doc.body.append(docked, hiddenPopover);

    ctx.doc.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(ctx.drawer.isOpen()).toBe(false);
    docked.remove();
    hiddenPopover.remove();

    // CommandPalette.isOpen() returning true also blocks drawer Esc
    await ctx.drawer.open('scratchpad');
    ctx.win.CommandPalette = { isOpen: () => true };
    ctx.doc.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(ctx.drawer.isOpen()).toBe(true);
    ctx.win.CommandPalette = { isOpen: () => false };
    ctx.doc.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(ctx.drawer.isOpen()).toBe(false);
  });
});
