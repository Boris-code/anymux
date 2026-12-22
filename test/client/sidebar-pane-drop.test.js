import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const ROUTER_SRC = readFileSync('plugins/ui/client/js/router.js', 'utf8');
const STORE_SRC = readFileSync('plugins/ui/client/js/store.js', 'utf8');
const AGENT_ICONS_DATA_SRC = readFileSync('plugins/ui/client/js/agent-icons-data.js', 'utf8');
const AGENT_STATUS_SRC = readFileSync('plugins/ui/client/js/agent-status.js', 'utf8');
const SHELL_SRC = readFileSync('plugins/ui/client/js/app-shell.js', 'utf8');
const MS_APP_SRC = readFileSync('plugins/ui/client/js/ms-app.js', 'utf8');
const WORKSPACE_CSS = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');

const STAGE_PANE_MIME = 'application/x-anymux-stage-pane';

const SHELL_HTML = `<!DOCTYPE html><html><body>
  <div class="ms-app">
    <aside class="ms-sidebar" id="ms-sidebar">
      <div class="sidebar-resizer"></div>
      <div class="server-context" id="ms-server-context"></div>
    </aside>
    <main class="ms-main">
      <header class="ms-topbar" id="ms-topbar">
        <div class="crumb" id="ms-crumb"></div>
        <h1 id="ms-page-title"></h1>
        <div id="ms-top-actions"></div>
      </header>
      <div class="ms-content" id="ms-view"></div>
    </main>
  </div>
  <div id="ms-server-popover" hidden></div>
  <div id="ms-rail-radar-popover" hidden></div>
  <div id="ms-modal" hidden></div>
  <div id="ms-toast"></div>
</body></html>`;

function createHarness({
  provider = 'tmux',
  serverId = 'local',
  route = null,
  sessions = null,
  withAgents = false,
  stageMode = null,
  registerWorkbenchView = false,
} = {}) {
  const dom = new JSDOM(SHELL_HTML, {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  // Route window timers through Vitest fake timers when enabled.
  win.setTimeout = (fn, delay) => setTimeout(fn, delay);
  win.clearTimeout = (id) => clearTimeout(id);

  loadSlots(win);
  win.eval(ROUTER_SRC);
  win.eval(STORE_SRC);
  if (withAgents) {
    win.eval(AGENT_ICONS_DATA_SRC);
    win.eval(AGENT_STATUS_SRC);
  }
  win.eval(SHELL_SRC);
  win.eval(MS_APP_SRC);

  let currentStageMode = stageMode;
  const movePanesToTarget = vi.fn(async () => ({ ok: true }));
  win.Workbench = {
    movePanesToTarget,
    getStageMode: (_sid, wid) => {
      if (typeof currentStageMode === 'function') return currentStageMode(_sid, wid);
      return currentStageMode;
    },
  };

  let openWorkbenchAction = null;
  if (registerWorkbenchView) {
    openWorkbenchAction = vi.fn(async () => {});
    win.PanelSlots.terminalViews.register({
      id: 'workbench',
      mount: vi.fn(),
      unmount: vi.fn(),
      windowAction: () => 'open-workbench',
      actions: { 'open-workbench': openWorkbenchAction },
    });
  }

  win.Store.setServers([
    { id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } },
    { id: 'remote-1', name: 'remote-1', kind: 'remote', address: { host: '10.0.0.9', port: 22 } },
  ]);
  win.Store.setHealth('local', { state: 'online', latencyMs: 1, capabilities: {} });
  win.Store.setHealth('remote-1', { state: 'online', latencyMs: 25, capabilities: {} });

  const defaultSessions = [
    {
      id: '$0',
      name: 'main',
      windows: [
        { id: '@0', index: 0, name: 'editor', panes: [{ id: '%1', active: true }, { id: '%2', active: false }] },
        { id: '@1', index: 1, name: 'logs', panes: [{ id: '%3', active: true }] },
      ],
    },
    {
      id: '$1',
      name: 'backend',
      windows: [
        { id: '@2', index: 0, name: 'server', panes: [{ id: '%4', active: true }] },
      ],
    },
  ];

  win.Store.setWorkspace(serverId, {
    provider,
    actions: { createSession: true, createWindow: true, renameWindow: true, closeWindow: true },
    sessions: sessions || defaultSessions,
  });

  const activeRoute = route || {
    name: 'terminal',
    params: { serverId, sessionId: '$0', windowId: '@0', paneId: '%1' },
  };
  win.Store.setRoute(activeRoute);
  win.Store.subscribe((_state, meta) => {
    if (meta && meta.kind === 'request') return;
    win.AppShell.render();
  });
  win.AppShell.render();
  win.MsApp._bindEvents();

  return {
    win,
    doc: win.document,
    Store: win.Store,
    AppShell: win.AppShell,
    MsApp: win.MsApp,
    movePanesToTarget,
    openWorkbenchAction,
    setStageMode(nextMode) {
      currentStageMode = nextMode;
      win.AppShell.render();
    },
    cleanup() {
      dom.window.close();
    },
  };
}

function makeDragEvent(win, type, { types = [STAGE_PANE_MIME], data = {}, relatedTarget = null } = {}) {
  const event = new win.Event(type, { bubbles: true, cancelable: true });
  const store = Object.assign({}, data);
  const typeList = Array.isArray(types) ? types.slice() : [];
  const dataTransfer = {
    types: typeList,
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(mime, value) {
      store[mime] = String(value);
      if (!typeList.includes(mime)) typeList.push(mime);
    },
    getData(mime) {
      return Object.prototype.hasOwnProperty.call(store, mime) ? store[mime] : '';
    },
  };
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true });
  if (relatedTarget !== null) {
    Object.defineProperty(event, 'relatedTarget', { value: relatedTarget, configurable: true });
  }
  return event;
}

describe('sidebar cross-window pane drag-and-drop', () => {
  let harness = null;

  afterEach(() => {
    vi.useRealTimers();
    if (harness) {
      harness.cleanup();
      harness = null;
    }
  });

  it('highlights a valid target window row and triggers movePanesToTarget on drop', () => {
    harness = createHarness();
    const { win, doc, movePanesToTarget } = harness;
    const stageGroup = { id: 'grp-1', panes: ['%1', '%2'], split: 'horizontal' };
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1', '%2'],
      groupId: 'grp-1',
      stageGroup,
      sourcePaneCount: 2,
    };

    const targetRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const targetBtn = targetRow.querySelector('.tree-item');
    expect(targetRow).toBeTruthy();

    const overEvent = makeDragEvent(win, 'dragover');
    targetBtn.dispatchEvent(overEvent);

    expect(overEvent.defaultPrevented).toBe(true);
    expect(overEvent.dataTransfer.dropEffect).toBe('move');
    expect(targetRow.classList.contains('is-pane-drop-target')).toBe(true);

    const dropEvent = makeDragEvent(win, 'drop');
    targetBtn.dispatchEvent(dropEvent);

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(targetRow.classList.contains('is-pane-drop-target')).toBe(false);
    expect(movePanesToTarget).toHaveBeenCalledTimes(1);
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@0',
      paneId: '%1',
      paneIds: ['%1', '%2'],
      targetWindowId: '@1',
      stageGroup,
      groupId: 'grp-1',
      targetLabel: 'logs',
    });
  });

  it('falls back to parsing application/x-anymux-stage-pane JSON on drop when __anymuxPaneDrag is absent', () => {
    harness = createHarness();
    const { win, doc, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = null;

    const payload = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const targetRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const dropEvent = makeDragEvent(win, 'drop', {
      types: [STAGE_PANE_MIME],
      data: { [STAGE_PANE_MIME]: JSON.stringify(payload) },
    });
    targetRow.dispatchEvent(dropEvent);

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      targetWindowId: '@1',
      stageGroup: null,
      groupId: null,
      targetLabel: 'logs',
    });
  });

  it('rejects dropping onto the source window itself and clears prior highlight', () => {
    harness = createHarness();
    const { win, doc, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const otherRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const sameRow = doc.querySelector('.tree-window-row[data-window="@0"]');

    otherRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    expect(otherRow.classList.contains('is-pane-drop-target')).toBe(true);

    const overSame = makeDragEvent(win, 'dragover');
    sameRow.dispatchEvent(overSame);
    expect(overSame.defaultPrevented).toBe(false);
    expect(sameRow.classList.contains('is-pane-drop-target')).toBe(false);
    expect(otherRow.classList.contains('is-pane-drop-target')).toBe(false);

    const dropSame = makeDragEvent(win, 'drop');
    sameRow.dispatchEvent(dropSame);
    expect(dropSame.defaultPrevented).toBe(false);
    expect(movePanesToTarget).not.toHaveBeenCalled();
  });

  it('rejects cross-host drops on both window and session rows', () => {
    vi.useFakeTimers();
    harness = createHarness({ serverId: 'remote-1' });
    const { win, doc, Store, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const remoteWinRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const overWin = makeDragEvent(win, 'dragover');
    remoteWinRow.dispatchEvent(overWin);
    expect(overWin.defaultPrevented).toBe(false);
    expect(remoteWinRow.classList.contains('is-pane-drop-target')).toBe(false);

    const dropWin = makeDragEvent(win, 'drop');
    remoteWinRow.dispatchEvent(dropWin);
    expect(dropWin.defaultPrevented).toBe(false);

    const remoteCollapsedSession = doc.querySelector('.tree-session-row[data-session="$1"]');
    const overSess = makeDragEvent(win, 'dragover');
    remoteCollapsedSession.dispatchEvent(overSess);
    expect(overSess.defaultPrevented).toBe(false);
    expect(remoteCollapsedSession.classList.contains('is-pane-drop-target')).toBe(false);

    vi.advanceTimersByTime(600);
    expect(Store.isSessionExpanded('remote-1', '$1')).toBe(false);

    const dropSess = makeDragEvent(win, 'drop');
    remoteCollapsedSession.dispatchEvent(dropSess);
    expect(dropSess.defaultPrevented).toBe(false);
    expect(movePanesToTarget).not.toHaveBeenCalled();
  });

  it('rejects non-tmux providers on both window and session rows', () => {
    vi.useFakeTimers();
    harness = createHarness({ provider: 'pty' });
    const { win, doc, Store, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const winRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const overWin = makeDragEvent(win, 'dragover');
    winRow.dispatchEvent(overWin);
    expect(overWin.defaultPrevented).toBe(false);
    expect(winRow.classList.contains('is-pane-drop-target')).toBe(false);

    const dropWin = makeDragEvent(win, 'drop');
    winRow.dispatchEvent(dropWin);
    expect(dropWin.defaultPrevented).toBe(false);

    const sessRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    const overSess = makeDragEvent(win, 'dragover');
    sessRow.dispatchEvent(overSess);
    expect(overSess.defaultPrevented).toBe(false);
    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(false);

    vi.advanceTimersByTime(600);
    expect(Store.isSessionExpanded('local', '$1')).toBe(false);

    expect(movePanesToTarget).not.toHaveBeenCalled();
  });

  it('ignores non-pane drags such as file uploads', () => {
    harness = createHarness();
    const { win, doc, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = null;

    const targetRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const overFile = makeDragEvent(win, 'dragover', { types: ['Files'] });
    targetRow.dispatchEvent(overFile);
    expect(overFile.defaultPrevented).toBe(false);
    expect(targetRow.classList.contains('is-pane-drop-target')).toBe(false);

    const dropFile = makeDragEvent(win, 'drop', { types: ['Files'] });
    targetRow.dispatchEvent(dropFile);
    expect(dropFile.defaultPrevented).toBe(false);
    expect(movePanesToTarget).not.toHaveBeenCalled();
  });

  it('auto-expands a collapsed session after ~450ms hover without resetting on repeated dragover, and cancels on dragleave', () => {
    vi.useFakeTimers();
    harness = createHarness();
    const { win, doc, Store } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const sessRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    const toggleBtn = sessRow.querySelector('[data-session-toggle="$1"]');
    const nameSpan = sessRow.querySelector('.tree-session-name');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(doc.querySelector('.tree-window-row[data-window="@2"]')).toBeNull();

    // Hover and leave early: timer must be cancelled.
    sessRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(true);
    vi.advanceTimersByTime(250);
    sessRow.dispatchEvent(makeDragEvent(win, 'dragleave', { relatedTarget: doc.getElementById('ms-server-context') }));
    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(false);
    vi.advanceTimersByTime(400);
    expect(Store.isSessionExpanded('local', '$1')).toBe(false);

    // Hover again, fire repeated dragover and child dragleave inside the same row: must expand at 450ms total.
    sessRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    vi.advanceTimersByTime(200);
    toggleBtn.dispatchEvent(makeDragEvent(win, 'dragleave', { relatedTarget: nameSpan }));
    nameSpan.dispatchEvent(makeDragEvent(win, 'dragover'));
    vi.advanceTimersByTime(200);
    expect(Store.isSessionExpanded('local', '$1')).toBe(false);

    vi.advanceTimersByTime(60);
    expect(Store.isSessionExpanded('local', '$1')).toBe(true);

    // Tree re-rendered: session expanded, highlight preserved on replacement row, and child window is now droppable.
    const expandedRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    expect(expandedRow.querySelector('[data-session-toggle="$1"]').getAttribute('aria-expanded')).toBe('true');
    expect(expandedRow.classList.contains('is-pane-drop-target')).toBe(true);
    const childWinRow = doc.querySelector('.tree-window-row[data-window="@2"]');
    expect(childWinRow).toBeTruthy();

    // Dragging onto the newly revealed window row works via event delegation.
    const overChild = makeDragEvent(win, 'dragover');
    childWinRow.dispatchEvent(overChild);
    expect(overChild.defaultPrevented).toBe(true);
    expect(childWinRow.classList.contains('is-pane-drop-target')).toBe(true);
    expect(expandedRow.classList.contains('is-pane-drop-target')).toBe(false);
  });

  it('allows dropping onto a target session row to create a new window (cross-session or multi-pane same-session)', () => {
    harness = createHarness();
    const { win, doc, movePanesToTarget } = harness;

    // Cross-session even with sourcePaneCount = 1.
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@1',
      paneId: '%3',
      paneIds: ['%3'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 1,
    };
    const otherSessionRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    const overOther = makeDragEvent(win, 'dragover');
    otherSessionRow.dispatchEvent(overOther);
    expect(overOther.defaultPrevented).toBe(true);
    expect(overOther.dataTransfer.dropEffect).toBe('move');
    expect(otherSessionRow.classList.contains('is-pane-drop-target')).toBe(true);

    const dropOther = makeDragEvent(win, 'drop');
    otherSessionRow.dispatchEvent(dropOther);
    expect(dropOther.defaultPrevented).toBe(true);
    expect(otherSessionRow.classList.contains('is-pane-drop-target')).toBe(false);
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@1',
      paneId: '%3',
      paneIds: ['%3'],
      targetSessionId: '$1',
      stageGroup: null,
      groupId: null,
      targetLabel: 'backend',
    });

    // Same-session with sourcePaneCount = 2 is also allowed (breaks out into new window).
    movePanesToTarget.mockClear();
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };
    const sameSessionRow = doc.querySelector('.tree-session-row[data-session="$0"]');
    const overSame = makeDragEvent(win, 'dragover');
    sameSessionRow.dispatchEvent(overSame);
    expect(overSame.defaultPrevented).toBe(true);
    expect(sameSessionRow.classList.contains('is-pane-drop-target')).toBe(true);

    const dropSame = makeDragEvent(win, 'drop');
    sameSessionRow.dispatchEvent(dropSame);
    expect(dropSame.defaultPrevented).toBe(true);
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      targetSessionId: '$0',
      stageGroup: null,
      groupId: null,
      targetLabel: 'main',
    });
  });

  it('rejects same-session single-pane drop while still allowing hover auto-expand on collapsed session', () => {
    vi.useFakeTimers();
    // Make $0 active so $1 starts collapsed; simulate dragging a single-pane window from $1.
    harness = createHarness({
      route: { name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0', paneId: '%1' } },
    });
    const { win, doc, Store, movePanesToTarget } = harness;

    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$1',
      windowId: '@2',
      paneId: '%4',
      paneIds: ['%4'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 1,
    };

    const sessRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    expect(sessRow.querySelector('[data-session-toggle="$1"]').getAttribute('aria-expanded')).toBe('false');

    const overEvent = makeDragEvent(win, 'dragover');
    sessRow.dispatchEvent(overEvent);

    // Drop onto same-session single-pane is prohibited: no preventDefault, no highlight.
    expect(overEvent.defaultPrevented).toBe(false);
    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(false);

    // Still expands after 450ms hover so user can inspect and drop onto child windows.
    vi.advanceTimersByTime(450);
    expect(Store.isSessionExpanded('local', '$1')).toBe(true);
    const expandedRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    expect(expandedRow.classList.contains('is-pane-drop-target')).toBe(false);

    const dropEvent = makeDragEvent(win, 'drop');
    expandedRow.dispatchEvent(dropEvent);
    expect(dropEvent.defaultPrevented).toBe(false);
    expect(movePanesToTarget).not.toHaveBeenCalled();
  });

  it('clears lingering drop highlight and cancels hover-expand timer on dragend', () => {
    vi.useFakeTimers();
    harness = createHarness();
    const { win, doc, Store } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    const sessRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    sessRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(true);

    // Fire dragend on window before the 450ms timer fires.
    vi.advanceTimersByTime(200);
    win.dispatchEvent(new win.Event('dragend'));

    expect(sessRow.classList.contains('is-pane-drop-target')).toBe(false);
    vi.advanceTimersByTime(400);
    expect(Store.isSessionExpanded('local', '$1')).toBe(false);

    // Also verify document-level dragend clears window-row highlight.
    const winRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    winRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    expect(winRow.classList.contains('is-pane-drop-target')).toBe(true);
    doc.dispatchEvent(new win.Event('dragend'));
    expect(winRow.classList.contains('is-pane-drop-target')).toBe(false);
  });

  it('continues handling drag-and-drop after sidebar tree re-renders', () => {
    harness = createHarness();
    const { win, doc, AppShell, movePanesToTarget } = harness;
    win.__anymuxPaneDrag = {
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    };

    // Force a full sidebar tree re-render with an added window.
    win.Store.setWorkspace('local', {
      provider: 'tmux',
      actions: { createSession: true, createWindow: true, renameWindow: true, closeWindow: true },
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            { id: '@0', index: 0, name: 'editor', panes: [{ id: '%1', active: true }, { id: '%2', active: false }] },
            { id: '@9', index: 2, name: 'fresh', panes: [{ id: '%9', active: true }] },
          ],
        },
      ],
    });
    AppShell.render();

    const freshRow = doc.querySelector('.tree-window-row[data-window="@9"]');
    expect(freshRow).toBeTruthy();

    const overEvent = makeDragEvent(win, 'dragover');
    freshRow.dispatchEvent(overEvent);
    expect(overEvent.defaultPrevented).toBe(true);
    expect(freshRow.classList.contains('is-pane-drop-target')).toBe(true);

    freshRow.dispatchEvent(makeDragEvent(win, 'drop'));
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      targetWindowId: '@9',
      stageGroup: null,
      groupId: null,
      targetLabel: 'fresh',
    });
  });

  it('defines distinct window (solid) and session (dashed) drop target styles across dark, light, and backdrop themes without text badges', () => {
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-window-row.is-pane-drop-target');
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-session-row.is-pane-drop-target::after');
    expect(WORKSPACE_CSS).toMatch(/\.tree-session-row\.is-pane-drop-target::after\s*\{[^}]*border:\s*1\.5px dashed/);
    expect(WORKSPACE_CSS).toContain('html[data-color-scheme="light"] .ms-app .tree-window-row.is-pane-drop-target');
    expect(WORKSPACE_CSS).toContain('html[data-backdrop-active] .ms-app .tree-window-row.is-pane-drop-target');
    expect(WORKSPACE_CSS).toContain('html[data-backdrop-active][data-color-scheme="light"] .ms-app .tree-window-row.is-pane-drop-target');
    expect(WORKSPACE_CSS).toContain('body.is-dragging-pane .ms-app .tree-row-actions');
    // Confirm the pseudo-element adds no helper copy or badges.
    expect(WORKSPACE_CSS).toMatch(/\.tree-session-row\.is-pane-drop-target::after\s*\{[^}]*content:\s*''/);
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-window-toggle[aria-expanded="true"] .tree-win-chev');
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-pane-list');
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-pane-row.active');
    expect(WORKSPACE_CSS).toContain('.ms-app .tree-window-row.is-pane-drop-target + .tree-pane-list');
    expect(WORKSPACE_CSS).toContain('html[data-backdrop-active] .ms-app .tree-pane-row.active');
    expect(WORKSPACE_CSS).toContain('html[data-backdrop-active][data-color-scheme="light"] .ms-app .tree-pane-row.active');
  });

  it('shows expand toggle only for multi-pane windows, renders all panes with controlled density, and toggles without navigating', () => {
    const now = Date.now() - 120_000;
    harness = createHarness({
      withAgents: true,
      registerWorkbenchView: true,
      stageMode: 'cockpit',
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            {
              id: '@0',
              index: 0,
              name: 'workspace',
              panes: [
                { id: '%1', index: 0, label: '前端代理', command: 'claude', title: '⠹ Fixing UI', active: true },
                { id: '%2', index: 1, command: 'zsh', title: 'zsh', active: false },
                { id: '%3', index: 2, command: 'node', title: 'dev-server', active: false },
              ],
            },
            {
              id: '@1',
              index: 1,
              name: 'single',
              panes: [{ id: '%4', index: 0, command: 'zsh', active: true }],
            },
          ],
        },
      ],
    });
    const { win, doc, openWorkbenchAction } = harness;
    win.AgentStatus.setSnapshot('local', {
      panes: {
        '%1': {
          paneId: '%1',
          status: 'permission',
          interactiveKind: 'question',
          agentType: 'claude',
          appKind: 'claude',
          shortModel: 'opus-4.6',
          prompt: 'Should not leak prompt summary into sidebar row',
          subagentCount: 3,
          unread: true,
          updatedAt: now,
        },
      },
      windows: {},
      sessions: {},
    });
    win.AppShell.render();

    // Single-pane window has zero extra toggle controls.
    const singleRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    expect(singleRow.classList.contains('has-panes')).toBe(false);
    expect(singleRow.querySelector('.tree-window-toggle')).toBeNull();

    // Multi-pane window starts collapsed in cockpit mode.
    const multiRow = doc.querySelector('.tree-window-row[data-window="@0"]');
    const toggleBtn = multiRow.querySelector('.tree-window-toggle[data-window-toggle="@0"]');
    expect(multiRow.classList.contains('has-panes')).toBe(true);
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(doc.querySelector('.tree-pane-list')).toBeNull();

    // Clicking toggle expands all panes without triggering window navigation.
    const beforeHash = win.location.hash;
    toggleBtn.click();
    expect(openWorkbenchAction).not.toHaveBeenCalled();
    expect(win.location.hash).toBe(beforeHash);

    const paneList = doc.querySelector('.tree-pane-list[data-window="@0"]');
    expect(paneList).toBeTruthy();
    const paneRows = [...paneList.querySelectorAll('.tree-pane-row')];
    expect(paneRows).toHaveLength(3);

    // Focused pane highlighted; custom label, status icon, app icon, subagent ×3, cue & relative time rendered.
    expect(paneRows[0].classList.contains('active')).toBe(true);
    expect(paneRows[0].getAttribute('aria-current')).toBe('true');
    expect(paneRows[0].classList.contains('is-question')).toBe(true);
    expect(paneRows[0].querySelector('.agent-state-ico.is-question')).toBeTruthy();
    expect(paneRows[0].querySelector('.agent-app-icon.is-kind-claude')).toBeTruthy();
    expect(paneRows[0].querySelector('.agent-row-title')?.textContent).toBe('前端代理');
    expect(paneRows[0].querySelector('.agent-row-subagents')?.textContent).toBe('×3');
    expect(paneRows[0].querySelector('.tree-pane-cue')?.textContent).toBe('待回答');
    expect(paneRows[0].querySelector('.agent-row-time[data-ts]')?.textContent).toBeTruthy();
    // Strict density: no model name and no prompt summary leaked into pane row.
    expect(paneRows[0].querySelector('.agent-row-model')).toBeNull();
    expect(paneRows[0].textContent).not.toContain('opus-4.6');
    expect(paneRows[0].textContent).not.toContain('Should not leak prompt summary');

    // Non-agent panes (ordinary terminal + node server) are also shown cleanly.
    expect(paneRows[1].classList.contains('active')).toBe(false);
    expect(paneRows[1].querySelector('.agent-row-title')?.textContent).toBe('zsh');
    expect(paneRows[2].querySelector('.agent-row-title')?.textContent).toBe('dev-server');

    // Clicking a pane row targets that exact window + pane with data-locate="1".
    paneRows[2].click();
    expect(openWorkbenchAction).toHaveBeenCalledTimes(1);
    const callArg = openWorkbenchAction.mock.calls[0][0];
    expect(callArg.node.dataset.window).toBe('@0');
    expect(callArg.node.dataset.pane).toBe('%3');
    expect(callArg.node.dataset.locate).toBe('1');
  });

  it('links multi-pane expansion with all 5 stageModes and respects manual expand/collapse overrides', () => {
    harness = createHarness({
      stageMode: 'cockpit',
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            { id: '@0', index: 0, name: 'active-multi', panes: [{ id: '%1', active: true }, { id: '%2', active: false }] },
            { id: '@1', index: 1, name: 'other-multi', panes: [{ id: '%3', active: true }, { id: '%4', active: false }] },
          ],
        },
      ],
    });
    const { doc, Store, setStageMode } = harness;

    // cockpit / deck / ribbon: all multi-pane windows collapsed by default.
    for (const mode of ['cockpit', 'deck', 'ribbon']) {
      setStageMode(mode);
      expect(doc.querySelector('.tree-pane-list')).toBeNull();
    }

    // tile / workplane: auto-expands ONLY the active multi-pane window.
    setStageMode('tile');
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeTruthy();
    expect(doc.querySelector('.tree-pane-list[data-window="@1"]')).toBeNull();

    setStageMode('workplane');
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeTruthy();
    expect(doc.querySelector('.tree-pane-list[data-window="@1"]')).toBeNull();

    // Switching back to cockpit/deck/ribbon auto-collapses an unpinned active window.
    setStageMode('cockpit');
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeNull();

    // Manual collapse in tile is remembered across tile and workplane.
    setStageMode('tile');
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeTruthy();
    doc.querySelector('.tree-window-toggle[data-window-toggle="@0"]').click();
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeNull();
    setStageMode('workplane');
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeNull();

    // Manually expanding in cockpit pins it open across mode switches.
    setStageMode('cockpit');
    doc.querySelector('.tree-window-toggle[data-window-toggle="@1"]').click();
    expect(doc.querySelector('.tree-pane-list[data-window="@1"]')).toBeTruthy();
    setStageMode('deck');
    expect(doc.querySelector('.tree-pane-list[data-window="@1"]')).toBeTruthy();

    // Removing server clears manual overrides cleanly.
    Store.removeServer('local');
    expect(Store.getWindowExpandOverride('local', '@0')).toBeNull();
    expect(Store.getWindowExpandOverride('local', '@1')).toBeNull();
  });

  it('falls back to DOM [data-stage-mode] when Workbench.getStageMode is unavailable', () => {
    harness = createHarness({ stageMode: null });
    const { win, doc } = harness;
    win.Workbench = { movePanesToTarget: harness.movePanesToTarget };
    win.AppShell.render();
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeNull();

    const stageHost = doc.createElement('div');
    stageHost.setAttribute('data-stage-mode', 'tile');
    doc.getElementById('ms-view').appendChild(stageHost);
    win.AppShell.render();
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeTruthy();

    stageHost.setAttribute('data-stage-mode', 'ribbon');
    win.AppShell.render();
    expect(doc.querySelector('.tree-pane-list[data-window="@0"]')).toBeNull();
  });

  it('supports direct dragging from sidebar pane rows onto another window or its expanded pane list, and rejects own window', () => {
    harness = createHarness({
      stageMode: 'tile',
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            { id: '@0', index: 0, name: 'editor', panes: [{ id: '%1', active: true, command: 'vim' }, { id: '%2', active: false, command: 'zsh' }] },
            { id: '@1', index: 1, name: 'logs', panes: [{ id: '%3', active: true, command: 'tail' }, { id: '%4', active: false, command: 'node' }] },
          ],
        },
      ],
    });
    const { win, doc, Store, movePanesToTarget } = harness;

    // Expand target window @1 too so we can test dropping onto its expanded pane list / pane row.
    Store.setWindowExpanded('local', '@1', true);

    const srcPaneRow = doc.querySelector('.tree-pane-row[data-pane="%1"]');
    expect(srcPaneRow.getAttribute('draggable')).toBe('true');

    const startEv = makeDragEvent(win, 'dragstart', { types: [] });
    srcPaneRow.dispatchEvent(startEv);

    expect(doc.body.classList.contains('is-dragging-pane')).toBe(true);
    expect(srcPaneRow.classList.contains('is-dragging-source')).toBe(true);
    expect(win.__anymuxPaneDrag).toEqual({
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$0',
      windowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 2,
    });
    expect(startEv.dataTransfer.getData('text/plain')).toBe('stage-pane:%1');
    expect(JSON.parse(startEv.dataTransfer.getData(STAGE_PANE_MIME))).toEqual(win.__anymuxPaneDrag);

    // Dragging onto source window row or sibling pane in own window @0 must be rejected.
    const ownWinRow = doc.querySelector('.tree-window-row[data-window="@0"]');
    const ownSiblingPane = doc.querySelector('.tree-pane-row[data-pane="%2"]');
    const overOwnWin = makeDragEvent(win, 'dragover');
    ownWinRow.dispatchEvent(overOwnWin);
    expect(overOwnWin.defaultPrevented).toBe(false);
    expect(ownWinRow.classList.contains('is-pane-drop-target')).toBe(false);

    const overOwnSibling = makeDragEvent(win, 'dragover');
    ownSiblingPane.dispatchEvent(overOwnSibling);
    expect(overOwnSibling.defaultPrevented).toBe(false);
    expect(ownWinRow.classList.contains('is-pane-drop-target')).toBe(false);

    // Dragging onto target window @1's expanded pane list (blank area or child pane row) highlights @1's window row.
    const targetWinRow = doc.querySelector('.tree-window-row[data-window="@1"]');
    const targetPaneList = doc.querySelector('.tree-pane-list[data-window="@1"]');
    const targetChildPane = doc.querySelector('.tree-pane-row[data-pane="%4"]');

    const overList = makeDragEvent(win, 'dragover');
    targetPaneList.dispatchEvent(overList);
    expect(overList.defaultPrevented).toBe(true);
    expect(overList.dataTransfer.dropEffect).toBe('move');
    expect(targetWinRow.classList.contains('is-pane-drop-target')).toBe(true);

    // Moving from @1 window row into @1 pane list preserves highlight without flicker.
    targetWinRow.dispatchEvent(makeDragEvent(win, 'dragleave', { relatedTarget: targetChildPane }));
    expect(targetWinRow.classList.contains('is-pane-drop-target')).toBe(true);

    const dropChild = makeDragEvent(win, 'drop');
    targetChildPane.dispatchEvent(dropChild);
    expect(dropChild.defaultPrevented).toBe(true);
    expect(targetWinRow.classList.contains('is-pane-drop-target')).toBe(false);
    expect(doc.body.classList.contains('is-dragging-pane')).toBe(false);
    expect(win.__anymuxPaneDrag).toBeNull();
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@0',
      paneId: '%1',
      paneIds: ['%1'],
      targetWindowId: '@1',
      stageGroup: null,
      groupId: null,
      targetLabel: 'logs',
    });
  });

  it('supports direct dragging from Live Strip (.sb-live-item) on tmux and disables draggable on non-tmux providers', () => {
    vi.useFakeTimers();
    const now = Date.now() - 60_000;
    harness = createHarness({
      withAgents: true,
      stageMode: 'tile',
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            { id: '@0', index: 0, name: 'editor', panes: [{ id: '%1', active: true, command: 'zsh' }, { id: '%2', active: false, command: 'zsh' }] },
          ],
        },
        {
          id: '$1',
          name: 'backend',
          windows: [
            { id: '@2', index: 0, name: 'worker', panes: [{ id: '%4', active: true, command: 'claude' }] },
          ],
        },
      ],
    });
    const { win, doc, Store, movePanesToTarget } = harness;
    win.AgentStatus.setSnapshot('local', {
      panes: {
        '%4': {
          paneId: '%4',
          status: 'working',
          agentType: 'claude',
          appKind: 'claude',
          updatedAt: now,
        },
      },
      windows: {},
      sessions: {},
    });
    win.AppShell.render();

    const liveItem = doc.querySelector('.sb-live-item[data-pane="%4"]');
    expect(liveItem).toBeTruthy();
    expect(liveItem.getAttribute('draggable')).toBe('true');

    const startEv = makeDragEvent(win, 'dragstart', { types: [] });
    liveItem.dispatchEvent(startEv);
    expect(doc.body.classList.contains('is-dragging-pane')).toBe(true);
    expect(win.__anymuxPaneDrag).toEqual({
      kind: 'stage-pane',
      serverId: 'local',
      sessionId: '$1',
      windowId: '@2',
      paneId: '%4',
      paneIds: ['%4'],
      groupId: null,
      stageGroup: null,
      sourcePaneCount: 1,
    });

    // Hovering collapsed own session $1 expands it after 450ms, while prohibiting same-session single-pane drop.
    const ownSessRow = doc.querySelector('.tree-session-row[data-session="$1"]');
    const overOwnSess = makeDragEvent(win, 'dragover');
    ownSessRow.dispatchEvent(overOwnSess);
    expect(overOwnSess.defaultPrevented).toBe(false);
    expect(ownSessRow.classList.contains('is-pane-drop-target')).toBe(false);
    vi.advanceTimersByTime(450);
    expect(Store.isSessionExpanded('local', '$1')).toBe(true);

    // Dropping onto own revealed window @2 is rejected.
    const ownWinRow = doc.querySelector('.tree-window-row[data-window="@2"]');
    const overOwnWin = makeDragEvent(win, 'dragover');
    ownWinRow.dispatchEvent(overOwnWin);
    expect(overOwnWin.defaultPrevented).toBe(false);

    // Dropping onto target window @0 succeeds.
    const targetWinRow = doc.querySelector('.tree-window-row[data-window="@0"]');
    const overTarget = makeDragEvent(win, 'dragover');
    targetWinRow.dispatchEvent(overTarget);
    expect(overTarget.defaultPrevented).toBe(true);
    expect(targetWinRow.classList.contains('is-pane-drop-target')).toBe(true);

    targetWinRow.dispatchEvent(makeDragEvent(win, 'drop'));
    expect(movePanesToTarget).toHaveBeenCalledWith({
      serverId: 'local',
      sourceWindowId: '@2',
      paneId: '%4',
      paneIds: ['%4'],
      targetWindowId: '@0',
      stageGroup: null,
      groupId: null,
      targetLabel: 'editor',
    });
    expect(doc.body.classList.contains('is-dragging-pane')).toBe(false);
    expect(win.__anymuxPaneDrag).toBeNull();

    // Verify dragend cleanup when cancelled without dropping (re-query after tree re-render).
    const freshLiveItem = doc.querySelector('.sb-live-item[data-pane="%4"]');
    freshLiveItem.dispatchEvent(makeDragEvent(win, 'dragstart', { types: [] }));
    expect(doc.body.classList.contains('is-dragging-pane')).toBe(true);
    doc.dispatchEvent(new win.Event('dragend'));
    expect(doc.body.classList.contains('is-dragging-pane')).toBe(false);
    expect(win.__anymuxPaneDrag).toBeNull();

    // Non-tmux provider must NOT mark pane rows or Live Strip items draggable.
    win.Store.setWorkspace('local', {
      provider: 'pty',
      actions: {},
      sessions: [
        {
          id: '$0',
          name: 'pty',
          windows: [
            { id: '@0', index: 0, name: 'shell', panes: [{ id: '%1', active: true, command: 'claude' }, { id: '%2', active: false, command: 'zsh' }] },
          ],
        },
      ],
    });
    win.AgentStatus.setSnapshot('local', {
      panes: {
        '%1': { paneId: '%1', status: 'working', agentType: 'claude', appKind: 'claude', updatedAt: now },
      },
      windows: {},
      sessions: {},
    });
    win.AppShell.render();
    expect(doc.querySelector('.tree-pane-row[data-pane="%1"]')?.getAttribute('draggable')).toBeNull();
    expect(doc.querySelector('.sb-live-item')?.getAttribute('draggable')).toBeNull();
  });

  it('unfreezes Live Strip after dragging a .sb-live-item finishes via drop or cancels via dragend', () => {
    const now = Date.now() - 60_000;
    harness = createHarness({
      withAgents: true,
      stageMode: 'tile',
      sessions: [
        {
          id: '$0',
          name: 'main',
          windows: [
            { id: '@0', index: 0, name: 'editor', panes: [{ id: '%1', active: true, command: 'zsh' }] },
          ],
        },
        {
          id: '$1',
          name: 'backend',
          windows: [
            { id: '@2', index: 0, name: 'worker', panes: [{ id: '%4', active: true, command: 'claude' }] },
          ],
        },
      ],
    });
    const { win, doc, AppShell, movePanesToTarget } = harness;
    win.AgentStatus.setSnapshot('local', {
      panes: {
        '%4': { paneId: '%4', status: 'working', agentType: 'claude', appKind: 'claude', updatedAt: now },
      },
      windows: {},
      sessions: {},
    });
    AppShell.render();

    const liveStrip = doc.querySelector('.sb-live-strip');
    const liveItem = doc.querySelector('.sb-live-item[data-pane="%4"]');
    expect(liveStrip).toBeTruthy();
    expect(liveItem).toBeTruthy();

    // Hovering .sb-live-strip freezes activity ordering (browsers suppress mouseout during DnD).
    liveStrip.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }));
    expect(AppShell._crossWindowActivityByServer.local.frozen).toBe(true);

    // Case 1: Drag cancelled with Esc / dragend without mouseout must unfreeze Live Strip.
    liveItem.dispatchEvent(makeDragEvent(win, 'dragstart', { types: [] }));
    doc.dispatchEvent(new win.Event('dragend'));
    expect(AppShell._crossWindowActivityByServer.local.frozen).toBe(false);

    // Case 2: Drag dropped onto another window row must unfreeze Live Strip immediately on drop.
    const freshStrip = doc.querySelector('.sb-live-strip');
    const freshItem = doc.querySelector('.sb-live-item[data-pane="%4"]');
    freshStrip.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }));
    expect(AppShell._crossWindowActivityByServer.local.frozen).toBe(true);

    freshItem.dispatchEvent(makeDragEvent(win, 'dragstart', { types: [] }));
    const targetWinRow = doc.querySelector('.tree-window-row[data-window="@0"]');
    targetWinRow.dispatchEvent(makeDragEvent(win, 'dragover'));
    targetWinRow.dispatchEvent(makeDragEvent(win, 'drop'));

    expect(movePanesToTarget).toHaveBeenCalledTimes(1);
    expect(AppShell._crossWindowActivityByServer.local.frozen).toBe(false);
  });
});
