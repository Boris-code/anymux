import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';
import { registerWorkbenchShell } from '../../plugins/workbench/client/shell.js';
import { BLOCKS, WORKSPACE_BLOCKS } from '../helpers/blocks.js';

const ROUTER = readFileSync('plugins/ui/client/js/router.js', 'utf8');
const STORE = readFileSync('plugins/ui/client/js/store.js', 'utf8');
const SHELL = readFileSync('plugins/ui/client/js/app-shell.js', 'utf8');
const SERVERS = readFileSync('plugins/ui/client/js/servers.js', 'utf8');

const SHELL_DOM = `<!DOCTYPE html><html><body>
  <div class="ms-app">
    <aside class="ms-sidebar">
      <div class="sidebar-resizer"></div>
      <button class="sidebar-toggle"></button>
      <div class="server-context" id="ms-server-context"></div>
    </aside>
    <main class="ms-main">
      <header class="mobile-header">
        <button class="mobile-workspace-trigger" data-action="mobile-workspace" aria-expanded="false"><span id="ms-mobile-title"></span><small id="ms-mobile-subtitle"></small></button>
        <div id="ms-mobile-tools"></div>
      </header>
      <header class="ms-topbar" id="ms-topbar">
        <div class="crumbs"><div class="window-context" id="ms-window-context"><div class="crumb" id="ms-crumb"></div><h1 id="ms-page-title"></h1><button type="button" class="window-context-copy" id="ms-window-context-copy" hidden></button></div></div>
        <div id="ms-top-actions"></div>
      </header>
      <div id="ms-view"></div>
    </main>
  </div>
  <button data-route="#/terminal/local" data-terminal-home></button>
  <button data-route="#/servers"></button>
  <button data-route="#/settings"></button>
  <div id="ms-server-popover" hidden></div>
  <div id="ms-toast"></div>
</body></html>`;

const TMUX_ACTIONS = {
  createSession: true,
  renameSession: true,
  closeSession: true,
  createWindow: true,
  renameWindow: true,
  closeWindow: true,
  splitPane: true,
  closePane: true,
  renamePane: true,
  tmuxLayout: true,
  capturePane: true,
  persistentAfterRestart: true,
};


function loadShell({ sections = true } = {}) {
  const dom = new JSDOM(SHELL_DOM, { url: 'http://localhost/', runScripts: 'outside-only' });
  const win = dom.window;
  loadSlots(win, { sections });
  win.eval(ROUTER);
  win.eval(STORE);
  win.eval(SHELL);
  return { win, Shell: win.AppShell, Store: win.Store, document: win.document };
}

function seedLocalTmux(Store, { sessions } = {}) {
  Store.setServers([{ id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } }]);
  Store.setHealth('local', {
    state: 'online',
    latencyMs: 3,
    checkedAt: new Date().toISOString(),
    facts: { platform: 'darwin', arch: 'arm64' },
    capabilities: { ssh: { available: true }, tmux: { available: true, version: '3.5a' } },
  });
  Store.setWorkspace('local', {
    serverId: 'local',
    provider: 'tmux',
    transport: 'local',
    persistence: 'tmux',
    pendingProvider: null,
    revision: 1,
    actions: TMUX_ACTIONS,
    sessions: sessions || [
      {
        id: '$0',
        name: 'DataAnt',
        active: true,
        windows: [
          { id: '@0', index: 1, name: '三绿', active: true, panes: [{ id: '%95', command: 'codex' }] },
          { id: '@2', index: 2, name: '风控点总结', active: false, panes: [{ id: '%12', command: 'fish' }] },
        ],
      },
    ],
  });
  Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0', paneId: '%95' } });
}

describe('AppShell sidebar tree', () => {
  let ctx;

  beforeEach(() => {
    ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
  });

  it('renders the server switcher in the topbar with the health dot and latency metadata', () => {
    const switcher = ctx.document.querySelector('#ms-crumb .crumb-host.server-switcher');
    expect(switcher).toBeTruthy();
    expect(ctx.document.querySelector('#ms-server-context .server-switcher')).toBeNull();
    expect(switcher.querySelector('.dot').className).toContain('online');
    expect(switcher.textContent).toContain('本机');
    expect(switcher.dataset.latency).toBe('3ms');
    expect(switcher.title).toContain('3ms');
  });

  it('shows a TMUX provider badge', () => {
    expect(ctx.document.querySelector('.provider-badge').textContent).toBe('TMUX');
  });

  it('renders sessions as groups with their window list', () => {
    const groups = ctx.document.querySelectorAll('.tree-session-group');
    expect(groups).toHaveLength(1);
    expect(groups[0].classList.contains('active')).toBe(true);
    expect(ctx.document.querySelectorAll('.tree-window-row')).toHaveLength(2);
  });

  it('puts stable server, provider and entity identity on sidebar rows', () => {
    const session = ctx.document.querySelector('.tree-session-row');
    const win = ctx.document.querySelector('.tree-window-row');
    expect(session.dataset).toMatchObject({
      sidebarEntity: 'session', serverId: 'local', provider: 'tmux', session: '$0', entityName: 'DataAnt',
    });
    expect(win.dataset).toMatchObject({
      sidebarEntity: 'window', serverId: 'local', provider: 'tmux', session: '$0', window: '@0', entityName: '三绿',
    });
  });

  it('escapes row attributes while preserving the dataset value', () => {
    seedLocalTmux(ctx.Store, { sessions: [{
      id: '$8', name: 'A&B "team"', active: true,
      windows: [{ id: '@9', index: 1, name: 'docs <draft>', active: true, panes: [] }],
    }] });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$8', windowId: '@9' } });
    ctx.Shell.render();
    expect(ctx.document.querySelector('.tree-session-row').dataset.entityName).toBe('A&B "team"');
    expect(ctx.document.querySelector('.tree-window-row').dataset.entityName).toBe('docs <draft>');
  });

  it('shows full window names with no first-character or ordinal anchor', () => {
    const rows = [...ctx.document.querySelectorAll('.tree-window-row')];
    const labels = rows.map((row) => row.querySelector('.tree-item-name').textContent);

    expect(labels).toEqual(['三绿', '风控点总结']);
    expect(ctx.document.querySelectorAll('.tree-window-list .index')).toHaveLength(0);
    rows.forEach((row) => {
      const text = row.querySelector('.tree-item').textContent;
      expect(text.startsWith('三绿') || text.startsWith('风控点总结')).toBe(true);
    });
    // Neither the bare first character nor the tmux index may stand in for a name.
    expect(labels).not.toContain('三');
    expect(labels).not.toContain('风');
    expect(labels).not.toContain('1');
    expect(labels).not.toContain('2');
  });

  it('keeps window names visible and ellipsised while the sidebar is collapsed', () => {
    // The fixture is already .sidebar-collapsed, but JSDOM applies no stylesheet,
    // so the collapsed rules are asserted against the CSS source.
    const styles = readFileSync('plugins/ui/client/css/style.css', 'utf8');

    expect(styles).not.toMatch(/sidebar-collapsed \.tree-window-list \.tree-item-name[\s\S]*?display:\s*none/);
    expect(styles).not.toContain('.tree-window-list .index');
    expect(styles).toMatch(/\.tree-window-list \.tree-item-name\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(styles).toMatch(/\.tree-window-list \.tree-item-name\s*\{[^}]*white-space:\s*nowrap/);
  });

  it('leads with the window name and shows its process as a bare name, once', () => {
    seedLocalTmux(ctx.Store, { sessions: [{
      id: '$8', name: '环境部署', active: true,
      windows: [
        // A node not yet updated still sends the path MSYS2 tmux reports.
        { id: '@1', index: 1, name: 'Anymux', active: true, panes: [{ id: '%1', command: 'C:\\\\Users\\\\me\\\\.local\\\\bin\\\\claude.exe' }] },
        { id: '@0', index: 0, name: 'bash', panes: [{ id: '%0', command: 'bash' }] },
      ],
    }] });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$8', windowId: '@1' } });
    ctx.Shell.render();
    const rows = [...ctx.document.querySelectorAll('.tree-window-row')];
    const named = rows.find((row) => row.dataset.window === '@1');
    expect(named.querySelector('.tree-item-name').textContent).toBe('Anymux');
    expect(named.querySelector('.cmd').textContent).toBe('claude');
    expect(named.textContent).not.toContain('Users');
    const auto = rows.find((row) => row.dataset.window === '@0');
    expect(auto.querySelector('.tree-item-name').textContent).toBe('bash');
    expect(auto.querySelector('.cmd')).toBeNull();
  });

  it('never lets the process squeeze the window name away', () => {
    const styles = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');
    const cmdRules = styles.match(/[^}]*\.cmd\s*\{[^}]*\}/g).filter((rule) => rule.includes('tree-window'));
    expect(cmdRules.join('\n')).not.toMatch(/flex-shrink:\s*0/);
    expect(styles).toMatch(/\.tree-window-row \.cmd \{[^}]*text-overflow:\s*ellipsis/);
    expect(styles).toMatch(/\.tree-window-row \.cmd \{[^}]*max-width:\s*45%/);
  });

  it('keeps the full name as the tooltip', () => {
    const first = ctx.document.querySelector('.tree-window-row .tree-item');
    expect(first.getAttribute('title')).toBe('三绿');
    expect(first.querySelector('.tree-item-name').textContent).toBe('三绿');
  });

  it('marks the routed window as current', () => {
    const activeWindows = ctx.document.querySelectorAll('.tree-window-list .tree-item.active');
    expect(activeWindows).toHaveLength(1);
    const active = activeWindows[0];
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(active.getAttribute('title')).toBe('三绿');
  });

  it('routes window entries to encoded stable ids', () => {
    const route = ctx.document.querySelector('.tree-window-row .tree-item').dataset.route;
    expect(route).toBe('#/terminal/local/%240/%400/%2595');
    expect(ctx.win.Router.parse(route).params).toEqual({
      serverId: 'local', sessionId: '$0', windowId: '@0', paneId: '%95',
    });
  });

  it('keeps creation direct and exposes permitted lifecycle actions through row menus', () => {
    expect(ctx.document.querySelector('[data-action="new-session"]')).toBeTruthy();
    expect(ctx.document.querySelector('[data-action="new-window"]').dataset.session).toBe('$0');
    const menus = [...ctx.document.querySelectorAll('[data-action="workspace-entity-menu"]')];
    expect(menus).toHaveLength(3);
    expect(menus.map(button => button.closest('[data-sidebar-entity]').dataset.window || '$0')).toEqual(['$0', '@0', '@2']);
    menus.forEach(button => {
      expect(button.getAttribute('aria-haspopup')).toBe('menu');
      expect(button.getAttribute('aria-controls')).toBe('ms-sidebar-context-menu');
    });
    expect(ctx.document.querySelector('[data-action^="rename-"],[data-action^="close-"]')).toBeNull();
    ctx.Store.setWorkspace('local', { ...ctx.Shell.workspace('local'), actions: { createSession: true } });
    ctx.Shell.render();
    expect(ctx.document.querySelector('[data-action="new-session"]')).toBeTruthy();
    expect(ctx.document.querySelector('[data-action="new-window"],[data-action="workspace-entity-menu"]')).toBeNull();
  });

  it('restores the same sidebar keyboard target on refresh without stealing terminal focus', () => {
    const original = ctx.document.querySelector('[data-window="@2"] .tree-item');
    original.focus();
    ctx.Store.setHealth('local', { state: 'online', latencyMs: 4, capabilities: {} });
    ctx.Shell.render();
    expect(ctx.document.querySelector('[data-window="@2"] .tree-item')).toBe(original);
    expect(ctx.document.activeElement).toBe(original);

    ctx.Store.setWorkspace('local', {
      serverId: 'local',
      provider: 'tmux',
      transport: 'local',
      persistence: 'tmux',
      pendingProvider: null,
      revision: 2,
      actions: TMUX_ACTIONS,
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', index: 1, name: '三绿-v2', active: true, panes: [{ id: '%95', command: 'codex' }] },
            { id: '@2', index: 2, name: '风控点总结', active: false, panes: [{ id: '%12', command: 'fish' }] },
          ],
        },
      ],
    });
    ctx.Shell.render();
    const replacement = ctx.document.querySelector('[data-window="@2"] .tree-item');
    expect(replacement).not.toBe(original);
    expect(original.isConnected).toBe(false);
    expect(ctx.document.activeElement).toBe(replacement);
    const terminalInput = ctx.document.createElement('textarea');
    ctx.document.getElementById('ms-view').append(terminalInput);
    terminalInput.focus();
    ctx.Store.setHealth('local', { state: 'online', latencyMs: 5, capabilities: {} });
    ctx.Shell.render();
    expect(ctx.document.activeElement).toBe(terminalInput);

    // Re-rendering with unchanged state preserves sidebar DOM identity without replacing innerHTML.
    const stableNode = ctx.document.querySelector('[data-window="@2"] .tree-item');
    ctx.Shell.render();
    expect(ctx.document.querySelector('[data-window="@2"] .tree-item')).toBe(stableNode);
  });

  it('escapes a hostile session name', () => {
    seedLocalTmux(ctx.Store, {
      sessions: [{ id: '$9', name: '<img src=x onerror=alert(1)>', windows: [] }],
    });
    ctx.Shell.render();

    const context = ctx.document.getElementById('ms-server-context');
    expect(context.querySelector('img')).toBeNull();
    expect(context.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('AppShell unavailable workspace', () => {
  it('offers a connection repair route for an auth failure, not a retry', () => {
    const ctx = loadShell();
    ctx.Store.setServers([{ id: 'edge', name: 'edge-lab', kind: 'remote', address: { host: '192.168.8.31' } }]);
    ctx.Store.setHealth('edge', {
      state: 'auth_required',
      checkedAt: new Date().toISOString(),
      error: { code: 'SSH_AUTH_REQUIRED', message: 'denied', action: 'edit_connection' },
      capabilities: {},
    });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'edge' } });
    ctx.Shell.render();

    const missing = ctx.document.querySelector('.workspace-missing');
    expect(missing.textContent).toContain('认证失败');
    expect(missing.querySelector('[data-route]').dataset.route).toBe('#/servers/edge/connection');
  });

  it('offers a retry for an offline server', () => {
    const ctx = loadShell();
    ctx.Store.setServers([{ id: 'archive', name: 'archive-node', kind: 'remote', address: { host: '10.24.8.39' } }]);
    ctx.Store.setHealth('archive', { state: 'offline', checkedAt: new Date().toISOString(), capabilities: {} });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'archive' } });
    ctx.Shell.render();

    expect(ctx.document.querySelector('.workspace-missing [data-action="probe"]')).toBeTruthy();
  });
});

describe('AppShell sidebar preferences', () => {
  it('writes the namespaced width variable the stylesheet reads', () => {
    const ctx = loadShell();
    ctx.Shell.setSidebarWidth(300);

    const app = ctx.document.querySelector('.ms-app');
    // The unprefixed name belongs to the legacy sidebar.
    expect(app.style.getPropertyValue('--ms-sidebar-width')).toBe('300px');
    expect(app.style.getPropertyValue('--sidebar-width')).toBe('');
    expect(ctx.Store.getState().ui.sidebarWidth).toBe(300);
  });

  it('clamps the width to the resizer range', () => {
    const ctx = loadShell();
    expect(ctx.Shell.setSidebarWidth(50)).toBe(220);
    expect(ctx.Shell.setSidebarWidth(9999)).toBe(420);
    expect(ctx.Shell.setSidebarWidth(248.6)).toBe(249);
  });

  it('toggles the collapsed class and the toggle affordance', () => {
    const ctx = loadShell();
    const toggle = ctx.document.querySelector('.sidebar-toggle');
    toggle.innerHTML = '<svg aria-hidden="true"><path d="M9 4v16"/></svg>';
    const icon = toggle.firstElementChild;
    ctx.Shell.setSidebarCollapsed(false);

    const app = ctx.document.querySelector('.ms-app');
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('收起侧边栏');
    expect(toggle.firstElementChild).toBe(icon);

    ctx.Shell.setSidebarCollapsed(true);
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('展开侧边栏');
    expect(toggle.firstElementChild).toBe(icon);
  });
});

/** The terminal has caught up with the seeded route, with this pane selected. */
function terminalIn(ctx, paneId) {
  ctx.win.TerminalTarget = { serverId: 'local', sessionId: '$0', windowId: '@0' };
  ctx.win.state = { currentPane: paneId };
  ctx.win.Api = { activeServerId: () => ctx.win.TerminalTarget.serverId, nodeUrl: (_id, path) => path };
}

describe('AppShell window bar', () => {
  it('does not mount a global .pane-git-chip in .ms-topbar .crumbs and keeps title copy intact', async () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    ctx.Shell.setTerminalHeader('local', ctx.Shell.workspace('local'), { sessionId: '$0', windowId: '@0' });
    ctx.win._copyToClipboard = vi.fn();
    ctx.win.eval(BLOCKS);
    ctx.win.BlockHost = { register: vi.fn(), render: vi.fn(), open: vi.fn() };
    const data = { root: '/tmp/repo', branch: 'feat/header-copy', files: [], detached: false };
    ctx.win.Blocks.ui.client = () => ({ get: async () => data });
    terminalIn(ctx, '%95');
    Object.defineProperty(ctx.document, 'visibilityState', { value: 'visible' });
    ctx.win.eval(WORKSPACE_BLOCKS);
    ctx.document.dispatchEvent(new ctx.win.Event('DOMContentLoaded'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.document.querySelector('.ms-topbar .crumbs .pane-git-chip')).toBeNull();
    ctx.document.getElementById('ms-page-title').click();
    expect(ctx.win._copyToClipboard).not.toHaveBeenCalled();
    ctx.document.getElementById('ms-window-context-copy').click();
    expect(ctx.win._copyToClipboard).toHaveBeenCalledExactlyOnceWith('本机 / DataAnt / 三绿 / codex');
    ctx.win.close();
  });

  describe('restored vs opened Git blocks', () => {
    it('lets a restored Git block wait for the terminal, and an opened one load at once', async () => {
      const ctx = loadShell();
      seedLocalTmux(ctx.Store);
      ctx.Shell.render();
      ctx.win.eval(BLOCKS);
      ctx.win.BlockHost = { register: vi.fn(), render: vi.fn(), open: vi.fn() };
      const get = vi.fn(async () => ({ root: '/repo', branch: 'main', files: [], detached: false }));
      ctx.win.Blocks.ui.client = vi.fn(() => ({ get, send: vi.fn() }));
      terminalIn(ctx, '%1');
      Object.defineProperty(ctx.document, 'visibilityState', { value: 'visible', configurable: true });
      ctx.win.eval(WORKSPACE_BLOCKS);

      const definition = ctx.win.BlockHost.register.mock.calls.find(([kind]) => kind === 'git')[1];
      const api = (restored) => new Proxy({ restored, params: { path: '/repo' }, serverId: 'local', id: 'b' }, {
        get: (target, name) => (name in target ? target[name] : () => undefined),
      });
      const blockReads = () => get.mock.calls.filter(([, query]) => query && query.path === '/repo');

      const restored = definition.create(api(true));
      expect(blockReads()).toHaveLength(0);
      restored.onShow();
      expect(blockReads()).toHaveLength(0);
      await vi.waitFor(() => expect(blockReads()).toHaveLength(1), { timeout: 3000 });
      restored.dispose();

      get.mockClear();
      const opened = definition.create(api(false));
      expect(blockReads()).toHaveLength(1);
      opened.dispose();

      get.mockClear();
      const gone = definition.create(api(true));
      gone.dispose();
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      expect(blockReads()).toHaveLength(0);
      ctx.win.close();
    });
  });

  describe('Git following the pane in focus', () => {
    const repo = (root) => ({ root, branch: root, files: [], detached: false });
    const notARepo = () => Object.assign(new Error('not_a_git_repository'), { status: 404 });

    /** Every default entry on the real blocks code. The route stays on %95 throughout. */
    function focusSetup({ selected = '%95', focused = selected } = {}) {
      const ctx = loadShell();
      seedLocalTmux(ctx.Store);
      ctx.Shell.render();
      ctx.Shell.setTerminalHeader('local', ctx.Shell.workspace('local'), { sessionId: '$0', windowId: '@0' });
      ctx.win.eval(BLOCKS);
      ctx.win.BlockHost = { register: vi.fn(), render: vi.fn(), open: vi.fn() };
      const repos = { '%95': repo('/repo/first'), '%7': repo('/repo/focused') };
      const get = vi.fn(async (_path, query) => {
        const answer = repos[query.paneId];
        if (answer instanceof Error) throw answer;
        return answer || Promise.reject(notARepo());
      });
      ctx.win.Blocks.ui.client = vi.fn(() => ({ get }));
      terminalIn(ctx, selected);
      const focus = { pane: focused, split: true };
      ctx.win._focusFollowsTmux = () => focus.split;
      ctx.win._resolveFocusedPaneId = vi.fn(() => (focus.pane instanceof Error ? Promise.reject(focus.pane) : Promise.resolve(focus.pane)));
      Object.defineProperty(ctx.document, 'visibilityState', { value: 'visible', configurable: true });
      ctx.win.eval(WORKSPACE_BLOCKS);
      const open = ctx.win.BlockHost.open;
      return { ctx, get, repos, focus, open };
    }
    const settled = () => new Promise((resolve) => { setTimeout(resolve, 0); });
    const entries = (ctx) => ({
      'the shortcut': () => ctx.document.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyG', bubbles: true })),
      'the command palette': () => ctx.win.PanelSlots.commands.get('git').run(),
      'Blocks.openGit': () => ctx.win.Blocks.openGit(),
    });

    it('accepts a fresh native focus reply on the first click without cancelling its own updated key', async () => {
      const { ctx, get, open } = focusSetup();
      ctx.Store.setRoute({ name: 'workbench', params: { serverId: 'local', viewId: 'v1' } });
      let current = { onTerminal: true, serverId: 'local', viewId: 'v1', clientId: 'native', paneId: '%95', key: 'cached' };
      ctx.win.Workbench = { currentContext: () => current, focusedContext: async () => {
        current = { ...current, paneId: '%7', key: 'fresh' };
        return { ...current, focusRequestKey: 'cached' };
      } };
      registerWorkbenchShell(ctx.win, ctx.win.Workbench);
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/focused' }));
      expect(get.mock.calls[0][1].paneId).toBe('%7'); ctx.win.close();
    });

    it('asks about the tmux active pane, not the pane in the route or the one attached with', async () => {
      const { ctx, get, open } = focusSetup({ focused: '%7' });
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/focused' }));
      expect(get.mock.calls[0][1]).toEqual({ path: '.', paneId: '%7' });
      ctx.win.close();
    });

    it('reaches the same repository from every default entry', async () => {
      for (const name of ['the shortcut', 'the command palette', 'Blocks.openGit']) {
        const { ctx, open } = focusSetup({ focused: '%7' });
        entries(ctx)[name]();
        await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/focused' }));
        ctx.win.close();
      }
    });

    it('uses the selected pane when the route is left behind, as tabs and phones do', async () => {
      const { ctx, get, open } = focusSetup({ selected: '%7', focused: '%7' });
      expect(ctx.Store.getState().route.params.paneId).toBe('%95');
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/focused' }));
      expect(get.mock.calls[0][1].paneId).toBe('%7');
      ctx.win.close();
    });

    it('opens what the pane is in now after cd in the same pane', async () => {
      const { ctx, repos, open } = focusSetup();
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/first' }));

      // cd in the same pane, with nothing to announce it.
      repos['%95'] = repo('/repo/moved');
      open.mockClear();
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/moved' }));
      ctx.win.close();
    });

    it('never falls back to the last repository outside one: the block says so itself', async () => {
      const { ctx, repos, open } = focusSetup();
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      open.mockClear();

      repos['%95'] = notARepo();
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '.', paneId: '%95' }));
      ctx.win.close();
    });

    it('opens nothing when tmux cannot say which pane has focus, and does not guess the first one', async () => {
      const { ctx, get, focus, open } = focusSetup();
      focus.pane = new Error('tmux 没有报告活动窗格');
      ctx.win.Blocks.openGit();
      await vi.waitFor(() => expect(ctx.document.body.textContent).toContain('无法确定当前窗格'));
      expect(get).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      ctx.win.close();
    });

    describe('moving on during the lookup', () => {
      const moves = {
        'another pane': (ctx) => { ctx.win.state.currentPane = '%9'; },
        'tabs from a split, on the same pane': (ctx) => { ctx.win._focusFollowsTmux = () => false; },
        'another window': (ctx) => {
          ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@2' } });
        },
        'another server': (ctx) => {
          ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'remote', sessionId: '$5', windowId: '@8' } });
        },
        'another page': (ctx) => {
          ctx.Store.setRoute({ name: 'settings', params: {} });
          ctx.win.state.currentPane = null;
        },
      };

      for (const [name, move] of Object.entries(moves)) {
        it(`drops the answer about focus after moving to ${name}`, async () => {
          const { ctx, get, open } = focusSetup({ focused: '%7' });
          let answer;
          ctx.win._resolveFocusedPaneId.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
          ctx.win.Blocks.openGit();
          await settled();
          move(ctx);
          answer('%7');
          await settled();
          expect(get).not.toHaveBeenCalled();
          expect(open).not.toHaveBeenCalled();
          ctx.win.close();
        });

        it(`drops the repository found after moving to ${name}`, async () => {
          const { ctx, open } = focusSetup({ focused: '%7' });
          let answer;
          ctx.win.Blocks.ui.client = () => ({ get: () => new Promise((resolve) => { answer = resolve; }) });
          ctx.win.Blocks.openGit();
          await settled();
          move(ctx);
          answer(repo('/repo/focused'));
          await settled();
          expect(open).not.toHaveBeenCalled();
          ctx.win.close();
        });
      }

      it('only the latest request opens anything', async () => {
        const { ctx, open } = focusSetup({ focused: '%7' });
        const answers = [];
        ctx.win.Blocks.ui.client = () => ({ get: () => new Promise((resolve) => { answers.push(resolve); }) });
        ctx.win.Blocks.openGit();
        await settled();
        ctx.win.Blocks.openGit();
        await settled();
        answers[1](repo('/repo/second'));
        answers[0](repo('/repo/first'));
        await settled();
        expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/repo/second' });
        ctx.win.close();
      });
    });

    describe('while the terminal has not caught up with the route', () => {
      it('never sends the old server\'s pane to the new server', async () => {
        const { ctx, get, open } = focusSetup({ focused: '%7' });
        // MsApp has set the server the route names; the window comes with the mount.
        ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'remote', sessionId: '$5', windowId: '@8' } });
        ctx.win.TerminalTarget = { serverId: 'remote', sessionId: null, windowId: null };

        ctx.win.Blocks.openGit();
        await settled();

        expect(ctx.win._resolveFocusedPaneId).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(ctx.document.body.textContent).toContain('还没打开好');
        ctx.win.close();
      });

      it('does not ask about the window being left either', async () => {
        const { ctx, get, open } = focusSetup({ focused: '%7' });
        ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@2' } });
        ctx.win.Blocks.openGit();
        await settled();
        expect(ctx.win._resolveFocusedPaneId).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        ctx.win.close();
      });
    });

    it('leaves an explicit path from a file alone', async () => {
      const { ctx, get, open } = focusSetup({ focused: '%7' });
      const items = ctx.win.Blocks.previewActions({ isDirectory: false, absPath: '/elsewhere/repo/a.txt' }, { paneId: '%3' });
      items.find((item) => item.label === 'Git').run();
      expect(open).toHaveBeenCalledExactlyOnceWith('git', { path: '/elsewhere/repo', paneId: '%3' });
      expect(ctx.win._resolveFocusedPaneId).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      ctx.win.close();
    });
  });

  it('copies the complete current server/session/window title only when the right copy icon is clicked', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.win._copyToClipboard = vi.fn();
    const copyBtn = ctx.document.getElementById('ms-window-context-copy');
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    ctx.document.getElementById('ms-page-title').click();
    expect(ctx.win._copyToClipboard).not.toHaveBeenCalled();
    copyBtn.click();
    expect(ctx.win._copyToClipboard).toHaveBeenLastCalledWith('本机 / DataAnt / 三绿 / codex');
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@2' });
    ctx.document.getElementById('ms-crumb').click();
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(1);
    copyBtn.click();
    expect(ctx.win._copyToClipboard).toHaveBeenLastCalledWith('本机 / DataAnt / 风控点总结 / fish');
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(2);
    ctx.document.querySelector('.crumbs').click();
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(2);
    expect(ctx.document.querySelector('.crumbs').hasAttribute('role')).toBe(false);
    expect(copyBtn.hidden).toBe(false);
    expect(copyBtn.title).toBe('复制：本机 / DataAnt / 风控点总结 / fish');
    expect(copyBtn.getAttribute('aria-label')).toBe('复制完整标题：本机 / DataAnt / 风控点总结 / fish');
    ctx.win.close();
  });

  it('keeps SSH group labels and stable targets through breadcrumb title-only updates', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    workspace.sessions[0].name = 'ssh-group-encoded-target';
    workspace.sessions[0].sshGroup = '开发环境';
    ctx.win._copyToClipboard = vi.fn();
    const params = { sessionId: '$0', windowId: '@0', paneId: '%95' };
    ctx.Shell.setTerminalHeader('local', workspace, params);
    const trigger = ctx.document.querySelector('#ms-page-title .crumb-trigger');
    expect(trigger.dataset.session).toBe('$0');
    expect(ctx.document.getElementById('ms-crumb').textContent).toContain('开发环境');
    ctx.Shell.setTerminalHeader('local', workspace, { ...params, titleOnly: true, paneTitle: '新标题' });
    expect(ctx.document.querySelector('#ms-page-title .crumb-trigger')).toBe(trigger);
    ctx.document.getElementById('ms-window-context-copy').click();
    expect(ctx.win._copyToClipboard).toHaveBeenLastCalledWith('本机 / 开发环境 / 三绿 / 新标题');
    expect(ctx.document.getElementById('ms-window-context-copy').title).not.toContain('ssh-group-encoded-target');
    ctx.win.close();
  });

  it('supports keyboard copying on the copy icon and hides it when the target is missing or not a terminal', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.win._copyToClipboard = vi.fn();
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    const context = ctx.document.getElementById('ms-window-context');
    const copyBtn = ctx.document.getElementById('ms-window-context-copy');
    expect(context.hasAttribute('role')).toBe(false);
    expect(copyBtn.hidden).toBe(false);
    for (const key of ['Enter', ' ']) {
      const event = new ctx.win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      copyBtn.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(2);
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@gone' });
    copyBtn.click();
    expect(copyBtn.hidden).toBe(true);
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(2);
    ctx.Shell.setHeader('全局', '设置', '');
    copyBtn.click();
    expect(copyBtn.hidden).toBe(true);
    expect(context.hasAttribute('title')).toBe(false);
    expect(ctx.win._copyToClipboard).toHaveBeenCalledTimes(2);
    ctx.win.close();
  });

  it('emphasizes the window title while retaining server and session in the breadcrumb', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });

    expect(ctx.document.getElementById('ms-topbar').classList.contains('terminal-layout')).toBe(true);
    expect(ctx.document.getElementById('ms-page-title').textContent).toBe('codex');
    expect(ctx.document.getElementById('ms-crumb').textContent).toBe('本机 / DataAnt / 三绿');
    expect(ctx.document.querySelector('#ms-crumb .crumb-window')?.textContent).toBe('三绿');
    expect(ctx.document.querySelector('.terminal-back-btn')).toBeNull();
  });

  it('keeps window navigation server-scoped in the single sidebar', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const local = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.Store.setServers([{ id: 'local', name: '本机', kind: 'local' }, { id: 'edge', name: '远端', kind: 'remote' }]);
    ctx.Store.setWorkspace('edge', { ...local, serverId: 'edge', sessions: [{
      id: '$0', name: '远端会话', windows: [{ id: '@0', index: 1, name: '远端任务', panes: [{ id: '%95' }] }],
    }] });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'edge', sessionId: '$0', windowId: '@0' } });
    ctx.Shell.render();
    const links = ctx.document.querySelectorAll('#ms-server-context .tree-window-row > .tree-item');
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toContain('远端任务');
    expect(ctx.win.Router.parse(links[0].dataset.route)).toEqual({ name: 'terminal', params: {
      serverId: 'edge', sessionId: '$0', windowId: '@0', paneId: '%95',
    } });
    expect(links[0].classList.contains('active')).toBe(true);
    ctx.win.close();
  });

  it('keeps useful context when a routed window or session disappears', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@gone' });
    expect(ctx.document.getElementById('ms-page-title').textContent).toBe('DataAnt');
    expect(ctx.document.getElementById('ms-crumb').textContent).toBe('本机 / DataAnt');
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$gone' });
    expect(ctx.document.getElementById('ms-page-title').textContent).toBe('终端工作台');
    expect(ctx.document.getElementById('ms-crumb').textContent).toBe('本机');
  });

  it('drops the terminal layout for a non-terminal page', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.Shell.setTerminalHeader('local', ctx.Store.getState().entities.workspaceByServerId.local, {});
    ctx.Shell.setHeader('全局', '状态', '');

    expect(ctx.document.getElementById('ms-topbar').classList.contains('terminal-layout')).toBe(false);
    expect(ctx.document.getElementById('ms-page-title').textContent).toBe('状态');
  });

  it('renders structured host/session breadcrumb segments while preserving textContent and literal slashes', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    workspace.sessions[0].name = 'work / main';
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });

    const crumb = ctx.document.getElementById('ms-crumb');
    expect(crumb.textContent).toBe('本机 / work / main / 三绿');
    expect(crumb.querySelector('.crumb-host')?.textContent).toBe('本机');
    expect(crumb.querySelector('.crumb-session')?.textContent).toBe('work / main');
    expect(crumb.querySelector('.crumb-window')?.textContent).toBe('三绿');
    expect(ctx.document.getElementById('ms-page-title').textContent).toBe('codex');
    expect(crumb.querySelectorAll('.crumb-sep')).toHaveLength(2);
    expect(crumb.querySelector('.crumb-sep')?.getAttribute('aria-hidden')).toBe('true');
    ctx.win.close();
  });

  it('tracks focused pane switches, explicit paneTitle overrides, single-pane deduplication, and empty panes fallback', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        {
          id: '$9',
          name: '工作环境管理',
          active: true,
          windows: [
            {
              id: '@4',
              index: 1,
              name: 'tmux panel',
              active: true,
              panes: [
                { id: '%84', index: 1, active: true, command: 'agy', label: '工作视图优化' },
                { id: '%130', index: 2, active: false, command: 'agy', label: '窗口卡顿优化' },
              ],
            },
            { id: '@8', index: 2, name: 'agy', active: false, panes: [{ id: '%158', index: 0, command: 'agy', title: 'agy' }] },
            { id: '@9', index: 3, name: '空窗格窗口', active: false, panes: [] },
          ],
        },
      ],
    });
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    const copyBtn = ctx.document.getElementById('ms-window-context-copy');
    const crumb = ctx.document.getElementById('ms-crumb');
    const pageTitle = ctx.document.getElementById('ms-page-title');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$9', windowId: '@4', paneId: '%84' });
    expect(crumb.textContent).toBe('本机 / 工作环境管理 / tmux panel');
    expect(pageTitle.textContent).toBe('工作视图优化');
    expect(copyBtn.title).toBe('复制：本机 / 工作环境管理 / tmux panel / 工作视图优化');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$9', windowId: '@4', paneId: '%130' });
    expect(crumb.textContent).toBe('本机 / 工作环境管理 / tmux panel');
    expect(pageTitle.textContent).toBe('窗口卡顿优化');
    expect(copyBtn.title).toBe('复制：本机 / 工作环境管理 / tmux panel / 窗口卡顿优化');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$9', windowId: '@4', paneId: '%999', paneTitle: '临时终端' });
    expect(crumb.textContent).toBe('本机 / 工作环境管理 / tmux panel');
    expect(pageTitle.textContent).toBe('临时终端');
    expect(copyBtn.title).toBe('复制：本机 / 工作环境管理 / tmux panel / 临时终端');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$9', windowId: '@8', paneId: '%158' });
    expect(crumb.textContent).toBe('本机 / 工作环境管理');
    expect(pageTitle.textContent).toBe('agy');
    expect(copyBtn.title).toBe('复制：本机 / 工作环境管理 / agy');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$9', windowId: '@9' });
    expect(crumb.textContent).toBe('本机 / 工作环境管理');
    expect(pageTitle.textContent).toBe('空窗格窗口');
    expect(copyBtn.title).toBe('复制：本机 / 工作环境管理 / 空窗格窗口');
    ctx.win.close();
  });

  it('renders structured non-terminal breadcrumb segments and clears empty crumbs', () => {
    const ctx = loadShell();
    ctx.Shell.setHeader('服务器 / api-linux', '连接', '');

    const crumb = ctx.document.getElementById('ms-crumb');
    expect(crumb.textContent).toBe('服务器 / api-linux');
    expect([...crumb.querySelectorAll('.crumb-seg')].map((n) => n.textContent)).toEqual(['服务器', 'api-linux']);
    expect(crumb.querySelectorAll('.crumb-sep')).toHaveLength(1);

    ctx.Shell.setHeader('', '空', '');
    expect(crumb.textContent).toBe('');
    expect(crumb.children).toHaveLength(0);
    ctx.win.close();
  });

  it('shows temporary is-copied feedback on click and clears it when leaving terminal context', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.win._copyToClipboard = vi.fn();
    const context = ctx.document.getElementById('ms-window-context');
    const copyBtn = ctx.document.getElementById('ms-window-context-copy');

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    copyBtn.click();
    expect(context.classList.contains('is-copied')).toBe(true);
    expect(copyBtn.classList.contains('is-copied')).toBe(true);

    ctx.Shell.setHeader('全局', '设置', '');
    expect(context.classList.contains('is-copied')).toBe(false);
    expect(copyBtn.classList.contains('is-copied')).toBe(false);
    ctx.win.close();
  });
});

describe('AppShell recent targets', () => {
  it('keys recents by server so two hosts never collide', () => {
    const ctx = loadShell();
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%1' });
    ctx.Shell.noteRecent({ serverId: 'api-linux', sessionId: '$0', windowId: '@1', paneId: '%1' });

    const recents = ctx.Shell.recentTargets();
    expect(recents).toHaveLength(2);
    expect(recents.map((r) => r.serverId)).toEqual(['api-linux', 'local']);
  });

  it('resolves a bare server route to its most recent window', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%12' });

    expect(ctx.Shell.resolveDefaultTarget('local').params).toEqual({
      serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%12',
    });
  });

  it('falls back to the first window when there is no history', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);

    expect(ctx.Shell.resolveDefaultTarget('local').params.windowId).toBe('@0');
  });

  it('returns null when the server has no windows at all', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, { sessions: [] });

    expect(ctx.Shell.resolveDefaultTarget('local')).toBeNull();
  });

  it('preserves recent paneId when an incomplete noteRecent update arrives and restores preferred/active pane', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [{
        id: '$0',
        name: 'DataAnt',
        active: true,
        windows: [
          { id: '@0', index: 1, name: 'first', active: true, panes: [{ id: '%1', active: true }] },
          {
            id: '@2',
            index: 2,
            name: 'second',
            active: false,
            panes: [
              { id: '%11', active: false, command: 'bash' },
              { id: '%12', active: true, command: 'codex' },
              { id: '%13', active: false, command: 'claude' },
            ],
          },
        ],
      }],
    });
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%13' });
    // Early mount before pane confirmation must not wipe out recorded paneId.
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@2', paneId: null });
    expect(ctx.Shell.resolveDefaultTarget('local').params).toEqual({
      serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%13',
    });

    // If that pane closed, fall back to the window's active pane before panes[0].
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%999' });
    expect(ctx.Shell.resolveDefaultTarget('local').params).toEqual({
      serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%12',
    });
  });

  it('falls back to an earlier still-existing recent window when the latest recent window was closed', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [{
        id: '$0',
        name: 'DataAnt',
        active: true,
        windows: [
          { id: '@0', index: 1, name: 'first', active: true, panes: [{ id: '%1' }] },
          { id: '@2', index: 2, name: 'second', active: false, panes: [{ id: '%12' }] },
        ],
      }],
    });
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%12' });
    ctx.Shell.noteRecent({ serverId: 'local', sessionId: '$0', windowId: '@99', paneId: '%99' });

    expect(ctx.Shell.resolveDefaultTarget('local').params).toEqual({
      serverId: 'local', sessionId: '$0', windowId: '@2', paneId: '%12',
    });
  });

  it('keeps [data-terminal-home] pointing to the remote server across settings and falls back if removed', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    ctx.win.PanelSlots.terminalViews.register({ id: 'workbench', currentContext: () => ({}), title: () => '工作台' });
    const homeBtn = ctx.document.querySelector('[data-terminal-home]');

    ctx.Store.setRoute({ name: 'workbench', params: { serverId: 'api-linux', viewId: 'v1' } });
    ctx.Shell.render();
    expect(homeBtn.dataset.route).toBe('#/terminal/api-linux');

    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();
    expect(homeBtn.dataset.route).toBe('#/terminal/api-linux');

    // Removing the remembered server safely falls back to local.
    ctx.Store.removeServer('api-linux');
    ctx.Shell.render();
    expect(homeBtn.dataset.route).toBe('#/terminal/local');
    ctx.win.close();
  });
});

describe('AppShell server picker', () => {
  it('opens above a low anchor, clamps the actual width and toggles the same trigger', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const anchor = ctx.document.querySelector('.sidebar-toggle');
    const popover = ctx.document.getElementById('ms-server-popover');
    anchor.getBoundingClientRect = () => ({ left: 950, top: 730, bottom: 760 });
    popover.getBoundingClientRect = () => ({ width: 306, height: 200 });
    ctx.Shell.showServerPicker(anchor);
    expect(popover.hidden).toBe(false);
    expect(popover.style.top).toBe('524px');
    expect(popover.style.left).toBe('706px');
    expect(anchor.getAttribute('aria-expanded')).toBe('true');
    ctx.Shell.showServerPicker(anchor);
    expect(popover.hidden).toBe(true);
    expect(anchor.getAttribute('aria-expanded')).toBe('false');
    anchor.getBoundingClientRect = () => ({ left: -20, top: 30, bottom: 60 });
    ctx.Shell.showServerPicker(anchor);
    expect(popover.style.left).toBe('12px');
    expect(popover.style.top).toBe('66px');
    ctx.Shell.hideServerPicker();
    ctx.win.MobileUI = { isMobile: () => true };
    ctx.Shell.showServerPicker(anchor);
    expect(popover.style.maxHeight).toBe('');
    ctx.win.close();
  });

  it('sends an unreachable server to its connection page instead of a terminal', () => {
    const ctx = loadShell();
    ctx.Store.setServers([
      { id: 'local', name: '本机', kind: 'local' },
      { id: 'archive', name: 'archive-node', kind: 'remote', address: { host: '10.24.8.39' } },
    ]);
    ctx.Store.setHealth('local', { state: 'online', latencyMs: 2, capabilities: {} });
    ctx.Store.setHealth('archive', { state: 'offline', capabilities: {} });

    ctx.Shell.showServerPicker(ctx.document.querySelector('.sidebar-toggle'));

    const options = [...ctx.document.querySelectorAll('#ms-server-popover .server-option')];
    const routes = options.map((option) => option.dataset.route);
    expect(routes).toContain('#/terminal/local');
    expect(routes).toContain('#/servers/archive/connection');
  });

  it('renders expandable session and window crumb triggers with menu metadata and preserves plain text', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;

    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });

    const sessionBtn = ctx.document.querySelector('#ms-crumb .crumb-session.crumb-trigger[data-action="session-switcher"]');
    const windowBtn = ctx.document.querySelector('#ms-crumb .crumb-window.crumb-trigger[data-action="window-switcher"]');
    expect(sessionBtn).not.toBeNull();
    expect(sessionBtn.dataset.serverId).toBe('local');
    expect(sessionBtn.dataset.session).toBe('$0');
    expect(sessionBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(sessionBtn.getAttribute('aria-controls')).toBe('ms-server-popover');
    expect(sessionBtn.getAttribute('aria-expanded')).toBe('false');
    expect(sessionBtn.textContent).toBe('DataAnt');

    expect(windowBtn).not.toBeNull();
    expect(windowBtn.dataset.serverId).toBe('local');
    expect(windowBtn.dataset.session).toBe('$0');
    expect(windowBtn.dataset.window).toBe('@0');
    expect(windowBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(windowBtn.getAttribute('aria-controls')).toBe('ms-server-popover');
    expect(windowBtn.getAttribute('aria-expanded')).toBe('false');
    expect(windowBtn.textContent).toBe('三绿');
    ctx.win.close();
  });

  it('opens session picker excluding _anymux-internal, marks current session, toggles, and handles keyboard focus', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', name: '三绿', active: true, panes: [{ id: '%95', command: 'codex' }] },
            { id: '@2', name: '风控', active: false, panes: [{ id: '%12', command: 'fish' }] },
          ],
        },
        {
          id: '$1',
          name: '工作环境管理',
          active: false,
          windows: [{ id: '@4', name: 'tmux panel', active: true, panes: [{ id: '%84', command: 'agy' }] }],
        },
        {
          id: '$99',
          name: '_anymux-internal',
          internal: true,
          windows: [{ id: '@99', name: 'team', panes: [{ id: '%99' }] }],
        },
      ],
    });
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    const sessionBtn = ctx.document.querySelector('#ms-crumb .crumb-session.crumb-trigger');
    const popover = ctx.document.getElementById('ms-server-popover');

    ctx.Shell.showSessionPicker(sessionBtn, 'local', '$0');
    expect(popover.hidden).toBe(false);
    expect(popover.classList.contains('is-crumb-menu')).toBe(true);
    expect(popover.dataset.pickerKind).toBe('session');
    expect(sessionBtn.getAttribute('aria-expanded')).toBe('true');

    const options = [...popover.querySelectorAll('.crumb-option')];
    expect(options).toHaveLength(2);
    expect(options[0].classList.contains('is-current')).toBe(true);
    expect(options[0].getAttribute('aria-checked')).toBe('true');
    expect(options[0].querySelector('.crumb-option-meta')?.textContent).toBe('2 窗口');
    expect(options[1].dataset.route).toBe('#/terminal/local/%241/%404');
    expect(popover.querySelector('.crumb-popover-action[data-action="new-session"]')).not.toBeNull();

    // Arrow key navigation cycles through options
    options[0].focus();
    popover.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(ctx.document.activeElement).toBe(options[1]);

    // Calling setTerminalHeader while open keeps session picker rebound & expanded
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    const reboundBtn = ctx.document.querySelector('#ms-crumb .crumb-session.crumb-trigger');
    expect(reboundBtn.getAttribute('aria-expanded')).toBe('true');
    expect(popover.hidden).toBe(false);

    // Second click on same trigger toggles closed
    ctx.Shell.showSessionPicker(reboundBtn, 'local', '$0');
    expect(popover.hidden).toBe(true);
    expect(reboundBtn.getAttribute('aria-expanded')).toBe('false');
    ctx.win.close();
  });

  it('opens window picker with workbench action (without data-pane), multi-pane count, and new-window footer', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', name: 'Windows', active: true, panes: [{ id: '%81' }, { id: '%152' }] },
            { id: '@30', name: 'taoxi', active: false, panes: [{ id: '%107' }] },
          ],
        },
      ],
    });
    ctx.win.PanelSlots.terminalViews.register({
      id: 'workbench',
      mount: vi.fn(),
      unmount: vi.fn(),
      windowAction: () => 'open-workbench',
    });
    const workspace = ctx.Store.getState().entities.workspaceByServerId.local;
    ctx.Shell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0', paneId: '%152' });
    const windowBtn = ctx.document.querySelector('#ms-crumb .crumb-window.crumb-trigger');
    const popover = ctx.document.getElementById('ms-server-popover');

    ctx.Shell.showWindowPicker(windowBtn, 'local', '$0', '@0');
    expect(popover.hidden).toBe(false);
    expect(popover.dataset.pickerKind).toBe('window');
    expect(windowBtn.getAttribute('aria-expanded')).toBe('true');

    const options = [...popover.querySelectorAll('.crumb-option')];
    expect(options).toHaveLength(2);
    expect(options[0].classList.contains('is-current')).toBe(true);
    expect(options[0].dataset.action).toBe('open-workbench');
    expect(options[0].dataset.window).toBe('@0');
    expect(options[0].hasAttribute('data-pane')).toBe(false);
    expect(options[0].querySelector('.crumb-option-meta')?.textContent).toBe('2 窗格');
    expect(options[1].querySelector('.crumb-option-meta')).toBeNull();
    expect(popover.querySelector('.crumb-popover-action[data-action="new-window"]')?.dataset.session).toBe('$0');

    // Switching straight from window picker to session picker clears window expanded state
    const sessionBtn = ctx.document.querySelector('#ms-crumb .crumb-session.crumb-trigger');
    ctx.Shell.showSessionPicker(sessionBtn, 'local', '$0');
    expect(windowBtn.getAttribute('aria-expanded')).toBe('false');
    expect(sessionBtn.getAttribute('aria-expanded')).toBe('true');
    expect(popover.dataset.pickerKind).toBe('session');
    ctx.win.close();
  });
});

function seedTwoServers(Store) {
  Store.setServers([
    { id: 'local', name: '本机', kind: 'local', immutable: true, address: { host: '127.0.0.1' } },
    { id: 'api-linux', name: 'api-linux', kind: 'remote', address: { host: '10.0.0.21', port: 22 } },
  ]);
  Store.setHealth('local', { state: 'online', latencyMs: 2, capabilities: {} });
  Store.setHealth('api-linux', { state: 'degraded', latencyMs: 41, capabilities: {} });
  Store.setMetrics('local', { cpuPercent: 33, memPercent: 88, sampledAt: '2026-08-31T00:00:00Z' });
}

describe('AppShell shell modes', () => {
  it.each(['status', 'agents'])('focuses the entire status page for standalone=%s and restores the shell when leaving', (standalone) => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    ctx.win.history.replaceState(null, '', '/?standalone=' + standalone);
    const status = { name: 'server', params: { serverId: 'local', section: 'performance' } };
    expect(ctx.Shell.isStandaloneStatus(status)).toBe(true);
    ctx.Shell._syncMode(status);
    expect(ctx.document.documentElement.classList.contains('status-standalone')).toBe(true);

    for (const name of ['terminal', 'settings', 'servers']) {
      const route = { name, params: {} };
      expect(ctx.Shell.isStandaloneStatus(route)).toBe(false);
      ctx.Shell._syncMode(route);
      expect(ctx.document.documentElement.classList.contains('status-standalone')).toBe(false);
    }
    ctx.Shell._syncMode(status);
    expect(ctx.document.documentElement.classList.contains('status-standalone')).toBe(true);
    ctx.win.close();
  });

  it('keeps ordinary and unrecognized standalone URLs in the complete shell', () => {
    const ctx = loadShell();
    const route = { name: 'server', params: { serverId: 'local', section: 'agents' } };
    for (const search of ['', '?standalone=terminal']) {
      ctx.win.history.replaceState(null, '', '/' + search);
      expect(ctx.Shell.isStandaloneStatus(route)).toBe(false);
      ctx.Shell._syncMode(route);
      expect(ctx.document.documentElement.classList.contains('status-standalone')).toBe(false);
    }
    ctx.win.close();
  });

  it('maps each route to its mode', () => {
    const { Shell } = loadShell();
    expect(Shell.mode({ name: 'terminal', params: {} })).toBe('terminal');
    expect(Shell.mode({ name: 'servers', params: {} })).toBe('status');
    expect(Shell.mode({ name: 'server', params: { serverId: 'local' } })).toBe('status');
    expect(Shell.mode({ name: 'settings', params: {} })).toBe('settings');
    expect(Shell.mode({})).toBe('terminal');
  });

  it('marks the mode on the shell element so CSS can scope the sidebar width', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    const app = ctx.document.querySelector('.ms-app');

    ctx.Store.setRoute({ name: 'server', params: { serverId: 'local', section: 'performance' } });
    ctx.Shell.render();
    expect(app.classList.contains('mode-status')).toBe(true);
    expect(app.classList.contains('mode-terminal')).toBe(false);

    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();
    expect(app.classList.contains('mode-settings')).toBe(true);
    expect(app.classList.contains('mode-status')).toBe(false);

    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    expect(app.classList.contains('mode-terminal')).toBe(true);
    expect(app.classList.contains('mode-status')).toBe(false);
    expect(app.classList.contains('mode-settings')).toBe(false);
  });

  it('scopes the status width to its own property so terminal width is untouched', () => {
    // Visiting 状态 must not overwrite the width the user chose for the tree.
    const styles = readFileSync('plugins/ui/client/css/style.css', 'utf8');
    expect(styles).toMatch(/--ms-status-sidebar-width:\s*\d+px/);
    expect(styles).toMatch(/\.ms-app\.mode-status[\s\S]{0,120}--ms-sidebar-effective-width:\s*var\(--ms-status-sidebar-width\)/);
    // The resizer writes --ms-sidebar-width, so it must not be reachable there.
    expect(styles).toContain('.ms-app.mode-status .sidebar-resizer');
    const hideBlock = styles.slice(
      styles.indexOf('.ms-app.mode-status .sidebar-resizer'),
      styles.indexOf('.brand {'),
    );
    expect(hideBlock).toMatch(/display:\s*none/);
  });
});

describe('AppShell status server rail', () => {
  let ctx;

  beforeEach(() => {
    ctx = loadShell();
    seedTwoServers(ctx.Store);
    ctx.Store.setRoute({ name: 'server', params: { serverId: 'api-linux', section: 'performance' } });
    ctx.Shell.render();
  });

  it('replaces the session tree with a server overview list', () => {
    expect(ctx.document.querySelector('.server-rail')).toBeTruthy();
    expect(ctx.document.querySelector('.tree-window-row')).toBeNull();
    expect(ctx.document.querySelector('.server-switcher')).toBeNull();
    expect(ctx.document.querySelectorAll('.server-rail-item')).toHaveLength(2);
  });

  it('shows name, state, address and latency for each server', () => {
    const rows = [...ctx.document.querySelectorAll('.server-rail-item')];
    expect(rows[0].textContent).toContain('本机');
    expect(rows[0].querySelector('.dot').className).toContain('online');
    expect(rows[1].textContent).toContain('api-linux');
    expect(rows[1].textContent).toContain('10.0.0.21');
    expect(rows[1].textContent).toContain('41ms');
    expect(rows[1].querySelector('.dot').className).toContain('warn');
  });

  it('shows a known metric as a percentage and an unknown one as an em dash', () => {
    const rows = [...ctx.document.querySelectorAll('.server-rail-item')];
    expect(rows[0].querySelector('.server-rail-metrics').textContent).toContain('33%');
    expect(rows[0].querySelector('.server-rail-metrics').textContent).toContain('88%');
    // A server with no sample must never read as 0%.
    const remote = rows[1].querySelector('.server-rail-metrics').textContent;
    expect(remote).toContain('—');
    expect(remote).not.toContain('0%');
  });

  it('marks the routed server as selected', () => {
    const selected = ctx.document.querySelectorAll('.server-rail-item.selected');
    expect(selected).toHaveLength(1);
    expect(selected[0].dataset.railServer).toBe('api-linux');
    expect(selected[0].getAttribute('aria-current')).toBe('true');
  });

  it('routes each row to that server detail, keeping the current section', () => {
    ctx.Store.setRoute({ name: 'server', params: { serverId: 'api-linux', section: 'performance' } });
    ctx.Shell.render();
    const routes = [...ctx.document.querySelectorAll('.server-rail-item')].map((n) => n.dataset.route);
    // Switching servers while comparing performance must stay on performance.
    expect(routes).toEqual(['#/servers/local/performance', '#/servers/api-linux/performance']);
  });

  it('gives every server the same status sections, the Agent console included', () => {
    ctx.Store.setRoute({ name: 'server', params: { serverId: 'local', section: 'codex' } });
    ctx.Shell.render();
    const routes = [...ctx.document.querySelectorAll('.server-rail-item')].map((n) => n.dataset.route);
    // Every server runs the full panel, so a remote row links like the local one.
    expect(routes).toEqual(['#/servers/local/agents', '#/servers/api-linux/agents']);
    expect(ctx.Shell._titleFor({ name: 'server', params: { section: 'agents' } })).toBe('Agent 控制台');
  });

  it('falls back to the first visible local monitor section in rail links', () => {
    ctx.Store.setUi({ showPerformance: false, showClaude: true, showCodex: false });
    ctx.Store.setRoute({ name: 'server', params: { serverId: 'local', section: 'performance' } });
    ctx.Shell.render();

    expect(ctx.Shell.localStatusSections()).toEqual(['agents']);
    expect(ctx.Shell.defaultStatusSection('local')).toBe('agents');
    expect(ctx.Shell.resolveStatusSection('local', 'performance')).toBe('agents');
    expect(ctx.Shell.resolveStatusSection('api-linux', 'claude')).toBe('agents');
    expect([...ctx.document.querySelectorAll('.server-rail-item')].map((n) => n.dataset.route))
      .toEqual(['#/servers/local/agents', '#/servers/api-linux/agents']);
    expect(ctx.Shell._titleFor({ name: 'server', params: { section: 'agents' } })).toBe('Agent 控制台');
  });

  it('offers an add-server entry', () => {
    expect(ctx.document.querySelector('.server-rail, .tree-section-head')).toBeTruthy();
    expect(ctx.document.querySelector('[data-action="add-server"]')).toBeTruthy();
  });

  it('restores the session tree when going back to the terminal', () => {
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    expect(ctx.document.querySelector('.server-rail')).toBeNull();
    expect(ctx.document.querySelector('.server-switcher')).toBeTruthy();
    expect(ctx.document.querySelectorAll('.tree-window-row')).toHaveLength(2);
  });
});

describe('AppShell status server resolution', () => {
  it('prefers the routed server', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    expect(ctx.Shell.statusServerId({ name: 'server', params: { serverId: 'api-linux' } })).toBe('api-linux');
  });

  it('falls back to the remembered server when the route has none', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    ctx.Store.setUi({ lastStatusServerId: 'api-linux' });
    expect(ctx.Shell.statusServerId({ name: 'servers', params: {} })).toBe('api-linux');
  });

  it('falls back to local when the remembered server no longer exists', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    ctx.Store.setUi({ lastStatusServerId: 'deleted-host' });
    expect(ctx.Shell.statusServerId({ name: 'servers', params: {} })).toBe('local');
  });

  it('falls back to local with no preference at all', () => {
    const ctx = loadShell();
    seedTwoServers(ctx.Store);
    expect(ctx.Shell.statusServerId({ name: 'servers', params: {} })).toBe('local');
  });
});

describe('AppShell sections from the plugins on the page (PanelSlots)', () => {
  it('shows no tab, settings section or default for a plugin whose scripts are not there', () => {
    const ctx = loadShell({ sections: false });
    ctx.win.eval(SERVERS);
    seedTwoServers(ctx.Store);
    // Only the shell's own: the connection tab and three settings sections.
    expect(ctx.Shell.statusSections().map((s) => s.id)).toEqual(['connection']);
    expect(ctx.Shell.localStatusSections()).toEqual([]);
    expect(ctx.Shell.defaultStatusSection('local')).toBe('connection');
    expect(ctx.Shell.resolveStatusSection('local', 'performance')).toBe('connection');
    expect(ctx.Shell.settingsSections().map((s) => s.id)).toEqual(['appearance', 'workspace', 'security', 'about']);
    expect(ctx.Shell.settingsSection('management').id).toBe('appearance');

    // The metrics plugin's registration alone brings its tab back, first.
    ctx.win.eval(readFileSync('plugins/metrics/client/js/perf-section.js', 'utf8'));
    expect(ctx.Shell.statusSections().map((s) => s.id)).toEqual(['performance', 'connection']);
    expect(ctx.Shell.defaultStatusSection('local')).toBe('performance');
  });

  it('orders every plugin section and resolves the former usage pages to the Agent console', () => {
    const ctx = loadShell();
    ctx.win.eval(SERVERS);
    seedTwoServers(ctx.Store);
    expect(ctx.Shell.statusSections().map((s) => s.id)).toEqual(['performance', 'agents', 'sessions', 'connection']);
    expect(ctx.Shell.resolveStatusSection('local', 'codex')).toBe('agents');
    ctx.Store.setUi({ showPerformance: false, showClaude: false, showCodex: true });
    expect(ctx.Shell.statusSections().map((s) => s.id)).toEqual(['agents', 'sessions', 'connection']);
  });
});

describe('AppShell settings navigation', () => {
  it('renders a settings nav instead of the server tree', () => {
    const ctx = loadShell();
    ctx.win.eval(SERVERS);
    seedTwoServers(ctx.Store);
    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();

    const items = [...ctx.document.querySelectorAll('.settings-nav-item')];
    expect(items.map((n) => n.dataset.settingsSection)).toEqual(['appearance', 'workspace', 'management', 'security', 'about']);
    expect(items.map((n) => n.textContent)).toEqual(['外观', '工作区', '管理中心', '连接与安全', '关于']);
    expect(ctx.document.querySelector('.server-rail')).toBeNull();
    expect(ctx.document.querySelector('.tree-window-row')).toBeNull();
  });

  it('marks the active settings section', () => {
    const ctx = loadShell();
    ctx.win.eval(SERVERS);
    ctx.win.ServersPage = { settingsSection: 'about' };
    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();
    const selected = ctx.document.querySelectorAll('.settings-nav-item.selected');
    expect(selected).toHaveLength(1);
    expect(selected[0].dataset.settingsSection).toBe('about');
  });
});

describe('AppShell sidebar width applies immediately', () => {
  const styles = readFileSync('plugins/ui/client/css/style.css', 'utf8');

  it('does not transition a width that comes from a custom property', () => {
    // A transitioned property whose value is substituted from an unregistered
    // custom property keeps its stale used value when only that property
    // changes: collapsing the sidebar, or entering status mode, kept painting
    // the previous width even though the property already resolved to the new one.
    const shellGrid = styles.slice(
      styles.indexOf('.ms-app {'),
      styles.indexOf('.ms-app.sidebar-collapsed {'),
    );
    expect(shellGrid).toContain('grid-template-columns: var(--ms-sidebar-effective-width)');
    expect(shellGrid).not.toMatch(/transition:[^;]*grid-template-columns/);

    const sidebar = styles.slice(styles.indexOf('.ms-sidebar {'), styles.indexOf('.sidebar-toggle {'));
    expect(sidebar).toContain('width: var(--ms-sidebar-effective-width)');
    expect(sidebar).not.toMatch(/transition:[^;]*\bwidth\b/);
  });

  it('hides the controls that cannot change a mode-scoped width', () => {
    // In status and settings mode the width is fixed by the mode, so a collapse
    // toggle there would only flip a preference with no visible effect.
    const block = styles.slice(
      styles.indexOf('.ms-app.mode-status .sidebar-resizer'),
      styles.indexOf('.brand {'),
    );
    expect(block).toContain('.ms-app.mode-status .sidebar-toggle');
    expect(block).toContain('.ms-app.mode-settings .sidebar-toggle');
    expect(block).toContain('.ms-app.mode-status .sidebar-resizer');
    expect(block).toContain('.ms-app.mode-settings .sidebar-resizer');
    expect(block).toMatch(/display:\s*none/);
  });
});

describe('AppShell mobile workspace sheet', () => {
  it('synchronizes preview reminders when the menu first opens', () => {
    const { win, Shell, Store } = loadShell();
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(Store);
    const syncAttention = vi.fn(); win.NotificationPanel = { syncAttention };
    Shell.openMobileWorkspaceSheet();
    expect(syncAttention).toHaveBeenCalledOnce();
    win.close();
  });

  it('makes the thumb rail follow the current server and resolves omitted pane IDs', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store);
    ctx.document.querySelector('.ms-main').insertAdjacentHTML('beforeend', '<nav class="mobile-dock"><button data-route="#/terminal/local" data-terminal-home></button><button data-action="mobile-files"></button><button data-route="#/servers"></button></nav>');
    const route = { name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } };
    ctx.Store.setRoute(route);
    ctx.Shell.render();
    expect(ctx.Shell.mobilePaneId(route)).toBe('%95');
    expect(ctx.document.querySelector('.mobile-dock [data-action="mobile-files"]').disabled).toBe(false);
    expect(ctx.document.querySelector('.mobile-dock [data-terminal-home]').getAttribute('aria-current')).toBe('page');
    ctx.win.TerminalTarget = { serverId: 'local', sessionId: '$0', windowId: '@0' };
    ctx.win.state = { currentSession: 'DataAnt', currentWindow: '1', currentPane: '%live' };
    expect(ctx.Shell.mobilePaneId(route)).toBe('%live');
    ctx.win.TerminalTarget.serverId = 'remote';
    expect(ctx.Shell.mobilePaneId(route)).toBe('%95');
    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();
    expect(ctx.document.querySelector('.mobile-dock [data-action="mobile-files"]').disabled).toBe(true);
    ctx.win.close();
  });

  it('contains focus in the sheet and restores the actual bottom trigger', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.win.MobileUI = { isMobile: () => true };
    const bottom = ctx.document.createElement('button');
    bottom.dataset.action = 'mobile-workspace';
    ctx.document.querySelector('.ms-main').appendChild(bottom);
    bottom.focus();
    ctx.Shell.openMobileWorkspaceSheet();
    expect(ctx.document.querySelector('.ms-app').inert).toBe(true);
    expect(bottom.getAttribute('aria-expanded')).toBe('true');
    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    const buttons = [...sheet.querySelectorAll('button')];
    buttons.at(-1).focus();
    ctx.document.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(ctx.document.activeElement).toBe(buttons[0]);
    ctx.document.dispatchEvent(new ctx.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(ctx.document.querySelector('.ms-app').inert).toBe(false);
    expect(ctx.document.activeElement).toBe(bottom);
    expect(bottom.getAttribute('aria-expanded')).toBe('false');
    ctx.win.close();
  });

  it('exposes the same creation shortcuts and per-row menus on desktop and mobile', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    ctx.Shell.openMobileWorkspaceSheet();

    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet.querySelector('.tree-section-head [data-action="new-session"]')).not.toBeNull();
    expect(sheet.querySelector('[data-action="new-window"]').dataset.session).toBe('$0');
    expect(sheet.querySelectorAll('[data-action="workspace-entity-menu"]')).toHaveLength(3);
    expect(sheet.querySelector('[data-action="close-session"]')).toBeNull();
    expect(sheet.querySelector('[data-action="close-window"]')).toBeNull();
    expect(ctx.document.querySelector('.ms-sidebar [data-action="close-session"]')).toBeNull();
    expect(ctx.document.querySelectorAll('.ms-sidebar .tree-menu-button')).toHaveLength(3);
    ctx.win.close();
  });

  it('offers session creation in an empty workspace and hides unsupported operations', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store, { sessions: [] });
    ctx.Shell.render();
    ctx.Shell.openMobileWorkspaceSheet();
    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet.querySelector('[data-action="new-session"]')).not.toBeNull();

    seedLocalTmux(ctx.Store);
    ctx.Store.setWorkspace('local', { ...ctx.Shell.workspace('local'), actions: {} });
    ctx.Shell.render();
    expect(sheet.querySelector('.tree-add-button')).toBeNull();
    expect(sheet.querySelectorAll('.tree-window-row')).toHaveLength(2);
    ctx.win.close();
  });

  it('uses the title trigger to expose active session and window navigation on phones', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();

    const trigger = ctx.document.querySelector('.mobile-workspace-trigger');
    expect(trigger.hidden).toBe(false);
    expect(trigger.textContent).toContain('1 三绿');
    expect(ctx.document.getElementById('ms-mobile-subtitle').textContent).toBe('DataAnt');
    expect(trigger.getAttribute('aria-label')).toContain('DataAnt / 1 三绿');

    ctx.Shell.openMobileWorkspaceSheet();
    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet.querySelector('[data-action="mobile-server"]').textContent).toContain('本机');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const active = sheet.querySelector('.tree-window-row .tree-item.active');
    expect(active.dataset.route).toContain('#/terminal/local/%240/%400');

    ctx.Store.setSessionExpanded('local', '$0', false);
    ctx.Shell.render();
    expect(sheet.querySelectorAll('.tree-window-row')).toHaveLength(2);

    ctx.Shell.closeMobileWorkspaceSheet();
    expect(ctx.document.getElementById('ms-mobile-workspace-sheet')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(ctx.document.activeElement).toBe(trigger);
  });

  it('moves live terminal controls between staging and the visible sheet', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    const tool = ctx.document.createElement('button');
    tool.className = 'terminal-refresh-btn';
    ctx.document.getElementById('ms-mobile-tools').appendChild(tool);

    ctx.Shell.openMobileWorkspaceSheet();
    expect(ctx.document.querySelector('#ms-mobile-workspace-tools .terminal-refresh-btn')).toBe(tool);

    ctx.Shell.closeMobileWorkspaceSheet({ restoreFocus: false });
    expect(ctx.document.querySelector('#ms-mobile-tools .terminal-refresh-btn')).toBe(tool);
  });

  it('keeps sessions and server switching on settings without duplicate primary navigation', () => {
    const ctx = loadShell();
    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();
    ctx.Shell.openMobileWorkspaceSheet();

    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();

    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet.classList.contains('has-terminal')).toBe(false);
    expect(sheet.querySelector('.mobile-menu-nav')).toBeNull();
    expect(sheet.querySelector('[data-route="#/settings"]')).toBeNull();
    expect(sheet.querySelector('[data-route="#/servers"]')).toBeNull();
    expect(sheet.querySelector('[data-action="notifications"]')).toBeNull();
    expect(sheet.querySelector('[data-terminal-home]')).toBeNull();
    expect(sheet.querySelector('#ms-mobile-workspace-tree')).not.toBeNull();
    expect(sheet.querySelector('[data-action="mobile-server"]')).not.toBeNull();
    expect(ctx.document.querySelector('.mobile-workspace-trigger').hidden).toBe(false);
    ctx.Shell.closeMobileWorkspaceSheet();
    ctx.Shell.openMobileWorkspaceSheet();
    const reopened = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(reopened.querySelector('.mobile-menu-nav')).toBeNull();
    expect(reopened.querySelector('[data-action="mobile-server"]')).not.toBeNull();
  });

  it('highlights and expands the active workbench session and filters mobile sheet sessions under terminal mode', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        { id: '$0', name: 'DataAnt', active: true, windows: [{ id: '@0', index: 1, name: 'main-win', active: true, panes: [{ id: '%1', command: 'fish' }] }] },
        { id: '$1', name: 'Infra', active: false, windows: [{ id: '@1', index: 1, name: 'logs-win', active: false, panes: [{ id: '%2', command: 'zsh' }] }] },
      ],
    });
    ctx.win.Blocks = { ui: { selectedContext: () => ({ onTerminal: true, serverId: 'local', sessionId: '$1', windowId: '@1' }) } };
    ctx.Store.setRoute({ name: 'workbench', params: { serverId: 'local', viewId: 'v1' } });
    ctx.Shell.render();

    const activeGroup = ctx.document.querySelector('.ms-sidebar .tree-session-group.active');
    expect(activeGroup.querySelector('[data-session="$1"]')).not.toBeNull();
    expect(activeGroup.querySelector('.tree-window-row .tree-item.active')).not.toBeNull();

    Object.defineProperty(ctx.win, 'innerWidth', { value: 375, configurable: true });
    ctx.Shell.openMobileWorkspaceSheet();
    const sheet = ctx.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet.classList.contains('has-terminal')).toBe(false);
    expect(sheet.querySelector('.ms-mobile-sheet-nav')).toBeNull();

    const filter = sheet.querySelector('#ms-mobile-workspace-filter');
    expect(filter).not.toBeNull();
    filter.value = 'infra';
    filter.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
    const groups = [...sheet.querySelectorAll('#ms-mobile-workspace-tree .tree-session-group')];
    expect(groups[0].hidden).toBe(true);
    expect(groups[1].hidden).toBe(false);

    // Terminal mode exposes compact quick-nav bar inside sheet since M1 hides .mobile-dock
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } });
    ctx.Shell.render();
    expect(sheet.classList.contains('has-terminal')).toBe(true);
    expect(sheet.querySelector('.ms-mobile-sheet-nav [data-route="#/servers"]')).not.toBeNull();
    expect(sheet.querySelector('.ms-mobile-sheet-nav [data-route="#/settings"]')).not.toBeNull();
    ctx.win.close();
  });
});


describe('native titlebar drag regions', () => {
  it('excludes only interactive header buttons like the copy icon and branch button, leaving text draggable', async () => {
    const dom = new JSDOM('<header class="workspace-chrome"><div id="ms-topbar"><div class="crumbs">'
      + '<div id="ms-window-context"><span>本机 / 会话 / 窗口</span><button id="ms-window-context-copy" hidden></button></div><button>feat/header-copy</button>'
      + '</div></div></header>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window;
    win.document.querySelector('header').getBoundingClientRect = () => ({ height: 44, top: 0 });
    win.document.querySelector('.crumbs').getBoundingClientRect = () => ({ left: 200, top: 8, width: 600, height: 28 });
    win.document.getElementById('ms-window-context').getBoundingClientRect = () => ({ left: 200, top: 8, width: 150, height: 28 });
    win.document.getElementById('ms-window-context-copy').getBoundingClientRect = () => ({ left: 322, top: 10, width: 22, height: 22 });
    win.document.querySelector('.crumbs > button').getBoundingClientRect = () => ({ left: 360, top: 8, width: 100, height: 28 });
    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: message => messages.push(message) } } };
    win.requestAnimationFrame = callback => { callback(); return 1; };
    win.eval(SHELL);
    win.AppShell._setHeaderCopy('本机 / 会话 / 窗口');
    await Promise.resolve();
    expect(messages.at(-1).exclusions).toEqual([
      { x: 322, y: 10, width: 22, height: 22 }, { x: 360, y: 8, width: 100, height: 28 },
    ]);
    expect(win.document.querySelector('.crumbs').hasAttribute('role')).toBe(false);
    dom.window.close();
  });

  it('keeps compact icon-only sidebar footer consistent across terminal, status, and settings views', () => {
    const css = readFileSync(new URL('../../plugins/ui/client/css/workspace.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.ms-app\s+\.ms-sidebar\s+\.sidebar-footer\s*,\s*\.ms-app\.sidebar-collapsed\s+\.ms-sidebar\s+\.sidebar-footer\s*\{[^}]*justify-content:\s*center;\s*height:\s*42px/);
    expect(css).toMatch(/\.ms-app\s+\.sidebar-footer\s+\.nav-item\s*\{[^}]*flex:\s*0\s+0\s+40px/);
    expect(css).toMatch(/\.ms-app\s+\.sidebar-footer\s+\.nav-item\s+span\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/\.ms-app\.mode-terminal\.sidebar-collapsed\s+\.ms-sidebar\s+\.sidebar-footer\s*\{[^}]*height:\s*auto/);
    expect(css).toMatch(/\.tree-view-toggle\s*,/);
    expect(css).toMatch(/\.ms-app\s+\.tree-row-actions\s*\{[^}]*position:\s*absolute/);
  });

  it('allows wrapped .preview-window-notice rows to expand cleanly and keeps row actions anchored to the primary line', () => {
    const css = readFileSync(new URL('../../plugins/ui/client/css/workspace.css', import.meta.url), 'utf8');
    const sessionRowRule = css.match(/\.ms-app\s+\.tree-session-row,\s*\.ms-app\s+\.tree-session-row\.active\s*\{[^}]*\}/)?.[0] || '';
    expect(sessionRowRule).toContain('height:auto;');
    expect(sessionRowRule).not.toMatch(/;\s*height:\s*22px\b/);

    const actionsRule = css.match(/\.ms-app\s+\.tree-row-actions\s*\{[^}]*\}/)?.[0] || '';
    expect(actionsRule).toContain('top:0;');
    expect(actionsRule).toContain('height:28px;');
    expect(actionsRule).not.toContain('top:50%');
    expect(css).toContain('.ms-app .tree-session-row > .tree-row-actions { height:22px; }');

    expect(css).toContain(':not(:has(> .preview-window-notice:is(:hover,:focus-within))) .tree-row-actions');
    const noticeRule = css.match(/\.ms-app\s+:is\(\.tree-session-row,\s*\.tree-window-row\)\s*>\s*\.preview-window-notice\s*\{[^}]*\}/)?.[0] || '';
    expect(noticeRule).toContain('flex:0 0 100%;');
    expect(noticeRule).toContain('margin:4px 0 2px;');
  });

  it('scopes sidebar .server-switcher layout rules under .ms-sidebar and keeps topbar .crumb-host compact', () => {
    const workspaceCss = readFileSync(new URL('../../plugins/ui/client/css/workspace.css', import.meta.url), 'utf8');
    const styleCss = readFileSync(new URL('../../plugins/ui/client/css/style.css', import.meta.url), 'utf8');
    expect(workspaceCss).toMatch(/\.ms-app\s+\.ms-sidebar\s+\.server-switcher,\s*\.ms-app\.sidebar-collapsed\s+\.ms-sidebar\s+\.server-switcher\s*\{/);
    expect(workspaceCss).toMatch(/\.workspace-chrome\s+\.ms-topbar\s+\.crumb-host\s*\{[^}]*width:auto;[^}]*height:22px;\s*min-height:22px;\s*margin:0;/);
    expect(styleCss).toMatch(/\.ms-app\.sidebar-collapsed\s+\.ms-sidebar\s+\.server-switcher\s*>\s*:last-child/);
    expect(styleCss).not.toMatch(/\.ms-app\.sidebar-collapsed\s+\.server-switcher\s*>\s*:last-child/);
  });

  it('reports interactive holes and updates them after a toolbar change', async () => {
    const dom = new JSDOM('<header class="workspace-chrome"><span>工作台</span><button>通知</button><summary>更多</summary></header>',
      { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window;
    const header = win.document.querySelector('header');
    const button = header.querySelector('button');
    const summary = header.querySelector('summary');
    header.getBoundingClientRect = () => ({ height: 44, top: 0 });
    button.getBoundingClientRect = () => ({ left: 900, top: 8, width: 28, height: 28 });
    summary.getBoundingClientRect = () => ({ left: 940, top: 8, width: 28, height: 28 });
    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: (message) => messages.push(message) } } };
    win.requestAnimationFrame = (callback) => { callback(); return 1; };
    win.eval(SHELL);
    expect(messages[0]).toMatchObject({ action: 'titlebarDragRegions', height: 44, viewportWidth: 1024,
      exclusions: [{ x: 900, y: 8, width: 28, height: 28 }, { x: 940, y: 8, width: 28, height: 28 }] });
    button.getBoundingClientRect = () => ({ left: 860, top: 8, width: 28, height: 28 });
    button.setAttribute('aria-pressed', 'true');
    await Promise.resolve();
    expect(messages.at(-1).exclusions[0].x).toBe(860);
    expect(messages.at(-1).exclusions).toHaveLength(2);
    const overlay = win.document.createElement('div'); overlay.className = 'fp-overlay';
    win.document.body.append(overlay);
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0, exclusions: [] });
    overlay.remove(); await Promise.resolve();
    expect(messages.at(-1).height).toBe(44);
    const notification = win.document.createElement('div'); notification.className = 'notification-panel';
    win.document.body.append(notification); await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    notification.remove(); await Promise.resolve();
    const picker = win.document.createElement('div'); picker.id = 'ms-server-popover'; picker.hidden = true;
    win.document.body.append(picker); await Promise.resolve();
    expect(messages.at(-1).height).toBe(44);
    picker.hidden = false; await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    picker.hidden = true; await Promise.resolve();
    expect(messages.at(-1).height).toBe(44);
    const dialog = win.document.createElement('dialog'); dialog.className = 'wb-history'; dialog.setAttribute('open', '');
    win.document.body.append(dialog); await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    dialog.removeAttribute('open'); await Promise.resolve();
    expect(messages.at(-1).height).toBe(44);
    dialog.remove();
    header.getBoundingClientRect = () => ({ height: 0, top: 0 });
    header.hidden = true; await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0, exclusions: [] });
    dom.window.close();
  });

  it('ignores hidden .fp-restoring overlays, closed <details> menu items, off-titlebar/0x0 controls, and resyncs on native fullscreen', async () => {
    const dom = new JSDOM('<header class="workspace-chrome">'
      + '<button id="sidebar-btn">侧栏</button>'
      + '<button id="hidden-pill" hidden>0</button>'
      + '<details id="wb-more"><summary id="more-btn">更多</summary>'
      + '<div class="wb-command-menu"><button id="menu-item">分割</button></div>'
      + '</details>'
      + '</header>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window;
    const header = win.document.querySelector('header');
    let sidebarLeft = 81;
    header.getBoundingClientRect = () => ({ height: 42, top: 0 });
    win.document.getElementById('sidebar-btn').getBoundingClientRect = () => ({ left: sidebarLeft, top: 6, width: 30, height: 30 });
    win.document.getElementById('hidden-pill').getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    win.document.getElementById('more-btn').getBoundingClientRect = () => ({ left: 840, top: 6, width: 30, height: 30 });
    win.document.getElementById('menu-item').getBoundingClientRect = () => ({ left: 700, top: 48, width: 168, height: 34 });

    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: (message) => messages.push(message) } } };
    win.requestAnimationFrame = (callback) => { callback(); return 1; };
    win.eval(SHELL);

    expect(messages.at(-1)).toMatchObject({
      action: 'titlebarDragRegions',
      height: 42,
      exclusions: [
        { x: 81, y: 6, width: 30, height: 30 },
        { x: 840, y: 6, width: 30, height: 30 },
      ],
    });

    // Invisible .fp-restoring overlay must NOT disable titlebar dragging
    const restoring = win.document.createElement('div');
    restoring.className = 'fp-overlay fp-restoring';
    win.document.body.append(restoring);
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(42);

    // Visible .fp-overlay DOES disable titlebar dragging
    restoring.classList.remove('fp-restoring');
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    restoring.remove();
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(42);

    // Opening <details> still skips menu items located below the 42px titlebar
    const details = win.document.getElementById('wb-more');
    details.setAttribute('open', '');
    await Promise.resolve();
    expect(messages.at(-1).exclusions).toHaveLength(2);

    // Native fullscreen event triggers titlebar resync when layout shifts
    const countBefore = messages.length;
    sidebarLeft = 12;
    win.document.dispatchEvent(new win.CustomEvent('anymux-native-fullscreen', { detail: { active: true } }));
    expect(messages.length).toBeGreaterThan(countBefore);
    expect(messages.at(-1).exclusions[0].x).toBe(12);
    dom.window.close();
  });

  it('temporarily auto-collapses expanded sidebar in narrow desktop band (< 960px) and restores when widened', () => {
    const ctx = loadShell();
    const app = ctx.document.querySelector('.ms-app');
    Object.defineProperty(ctx.win, 'innerWidth', { value: 1200, writable: true, configurable: true });
    ctx.Shell.setSidebarCollapsed(false);
    ctx.Shell.syncResponsiveSidebar();
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
    expect(ctx.Store.getState().ui.sidebarCollapsed).toBe(false);

    // Shrink below 960px -> DOM collapses, but Store preference stays expanded (false)
    ctx.win.innerWidth = 840;
    ctx.win.dispatchEvent(new ctx.win.Event('resize'));
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    expect(ctx.Store.getState().ui.sidebarCollapsed).toBe(false);

    // Widen back >= 960px -> restores expanded automatically
    ctx.win.innerWidth = 1100;
    ctx.win.dispatchEvent(new ctx.win.Event('resize'));
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);

    // Manual expand inside narrow band stays respected while narrow
    ctx.win.innerWidth = 840;
    ctx.win.dispatchEvent(new ctx.win.Event('resize'));
    expect(app.classList.contains('sidebar-collapsed')).toBe(true);
    ctx.Shell.setSidebarCollapsed(false);
    ctx.Shell.syncResponsiveSidebar();
    expect(app.classList.contains('sidebar-collapsed')).toBe(false);
    ctx.win.close();
  });

  it('preserves sidebar session tree scrollTop across settings/status round-trips', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store);
    ctx.Shell.render();

    const subnav = ctx.document.querySelector('#ms-server-context .subnav');
    expect(subnav).not.toBeNull();
    subnav.scrollTop = 145;

    ctx.Store.setRoute({ name: 'settings', params: {} });
    ctx.Shell.render();
    expect(ctx.document.querySelector('#ms-server-context .subnav')).toBeNull();

    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } });
    ctx.Shell.render();
    expect(ctx.document.querySelector('#ms-server-context .subnav').scrollTop).toBe(145);
    ctx.win.close();
  });

  it('hides internal sessions from sidebar trees and default target resolution while keeping lookup by id intact', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        {
          id: '$99',
          name: '_anymux-internal',
          internal: true,
          active: false,
          windows: [
            { id: '@99', index: 1, name: 'team-run_1', active: false, panes: [{ id: '%999', command: 'codex', cwd: '/repo' }] },
          ],
        },
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', index: 1, name: 'Windows', active: true, panes: [{ id: '%95', command: 'agy', cwd: '/repo' }] },
          ],
        },
      ],
    });
    ctx.Shell.render();

    const treeText = ctx.document.querySelector('#ms-server-context').textContent;
    expect(treeText).toContain('DataAnt');
    expect(treeText).not.toContain('_anymux-internal');
    expect(treeText).not.toContain('team-run_1');

    ctx.Shell.setWorktreeGrouping(true);
    const groupedText = ctx.document.querySelector('#ms-server-context').textContent;
    expect(groupedText).toContain('Windows');
    expect(groupedText).not.toContain('team-run_1');
    expect(groupedText).not.toContain('_anymux-internal');

    const fallbackTarget = ctx.Shell.resolveDefaultTarget('local');
    expect(fallbackTarget?.params?.sessionId).toBe('$0');
    expect(fallbackTarget?.params?.windowId).toBe('@0');
    expect(ctx.Shell._findSession(ctx.Shell.workspace('local'), '$99')?.name).toBe('_anymux-internal');
    ctx.win.close();
  });

  it('includes #ms-sidebar, #ms-rail-radar, and #ms-rail-radar-popover in index.html and covers titlebar drag when radar/context overlays open', async () => {
    const html = readFileSync('plugins/ui/client/index.html', 'utf8');
    expect(html).toContain('<aside class="ms-sidebar" id="ms-sidebar">');
    expect(html).toContain('<div class="rail-radar" id="ms-rail-radar"');
    expect(html).toContain('<div class="rail-radar-popover" id="ms-rail-radar-popover" hidden></div>');

    const dom = new JSDOM(
      '<header class="workspace-chrome"><button id="sb-btn">侧栏</button></header>'
      + '<aside class="ms-sidebar" id="ms-sidebar"><div id="ms-server-context"></div></aside>'
      + '<div class="rail-radar-popover" id="ms-rail-radar-popover" hidden></div>'
      + '<div class="context-menu ms-sidebar-context-menu" id="ms-sidebar-context-menu" hidden></div>',
      { url: 'http://localhost/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    win.document.querySelector('header').getBoundingClientRect = () => ({ height: 40, top: 0 });
    win.document.getElementById('sb-btn').getBoundingClientRect = () => ({ left: 10, top: 5, width: 28, height: 28 });
    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: (msg) => messages.push(msg) } } };
    win.requestAnimationFrame = (cb) => { cb(); return 1; };
    win.eval(SHELL);

    const baseCount = messages.length;
    expect(messages.at(-1).height).toBe(40);

    // Mutations inside #ms-sidebar are ignored and do not thrash titlebarDragRegions
    win.document.getElementById('ms-server-context').innerHTML = '<div class="subnav">updated</div>';
    await Promise.resolve();
    expect(messages).toHaveLength(baseCount);

    // Opening #ms-rail-radar-popover covers titlebar (height: 0)
    const radarPopover = win.document.getElementById('ms-rail-radar-popover');
    radarPopover.hidden = false;
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    radarPopover.hidden = true;
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(40);

    // Opening #ms-sidebar-context-menu covers titlebar (height: 0)
    const ctxMenu = win.document.getElementById('ms-sidebar-context-menu');
    ctxMenu.hidden = false;
    await Promise.resolve();
    expect(messages.at(-1).height).toBe(0);
    dom.window.close();
  });

  it('renders 2-level T1 sectioned sidebar with SVG actions, .sb-active-dot, pure .sb-icon-slot, and worktree grouping parity', () => {
    const ctx = loadShell();
    seedLocalTmux(ctx.Store, {
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', index: 0, name: 'Windows', active: true, panes: [{ id: '%1', command: 'codex', cwd: '/repo/app' }, { id: '%2', command: 'zsh', cwd: '/repo/app' }] },
            { id: '@1', index: 1, name: 'docs', active: false, panes: [{ id: '%3', command: 'fish', cwd: '/repo/docs' }] },
          ],
        },
        {
          id: '$1',
          name: 'bg-session',
          active: false,
          windows: [
            { id: '@2', index: 0, name: 'shell', active: false, panes: [{ id: '%4', command: 'fish', cwd: '/repo/bg' }] },
          ],
        },
      ],
    });
    ctx.win.PanelSlots.terminalViews.register({
      id: 'workbench',
      mount: vi.fn(),
      unmount: vi.fn(),
      windowAction: () => 'open-workbench',
    });
    ctx.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } });
    ctx.Shell.render();

    const sidebar = ctx.document.getElementById('ms-server-context');
    expect(sidebar.querySelector('.tree-agent-list')).toBeNull();
    expect(sidebar.querySelector('.tree-session-row .tree-chev')).toBeNull();
    expect(sidebar.querySelector('.tree-view-toggle svg.tree-act-svg')).not.toBeNull();
    expect(sidebar.querySelector('[data-action="new-session"] svg.tree-act-svg')).not.toBeNull();

    // Collapsed non-active session shows .sb-collapse-pill with window count
    const bgSession = sidebar.querySelector('.tree-session-row[data-session="$1"]');
    expect(bgSession.querySelector('.sb-collapse-pill')?.textContent).toBe('1');

    // Idle shell ('fish') is suppressed from .cmd
    const docsRow = sidebar.querySelector('.tree-window-row[data-window="@1"]');
    expect(docsRow.querySelector('.cmd')).toBeNull();

    const activeBtn = sidebar.querySelector('.tree-window-row > .tree-item.active');
    expect(activeBtn).not.toBeNull();
    expect(activeBtn.querySelector('.sb-active-bar.sb-active-dot')).not.toBeNull();

    // Worktree grouping parity keeps full .tree-window-row structure, action, collapsible group headers, and mobile filter compatibility
    ctx.Shell.setWorktreeGrouping(true);
    const wtRows = sidebar.querySelectorAll('.tree-window-row[data-sidebar-entity="window"]');
    expect(wtRows).toHaveLength(3);
    expect(wtRows[0].dataset.window).toBe('@0');
    expect(wtRows[0].querySelector('.tree-item')?.dataset.action).toBe('open-workbench');
    expect(wtRows[0].querySelector('.tree-row-actions .tree-menu-button svg.tree-dots-svg')).not.toBeNull();
    const firstWtToggle = sidebar.querySelector('[data-worktree-toggle]');
    expect(firstWtToggle).not.toBeNull();
    firstWtToggle.click();
    expect(sidebar.querySelectorAll('.tree-window-row[data-sidebar-entity="window"]')).toHaveLength(2);
    sidebar.querySelector('[data-worktree-toggle]').click();

    // Mobile filter works identically on worktree-grouped markup
    const mobileTree = ctx.document.createElement('div');
    mobileTree.id = 'ms-mobile-workspace-tree';
    mobileTree.innerHTML = ctx.Shell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } }, true);
    ctx.document.body.appendChild(mobileTree);
    ctx.Shell._applyMobileWorkspaceFilter('docs');
    const groups = mobileTree.querySelectorAll('.tree-session-group');
    expect(groups[0].hidden).toBe(true);
    expect(groups[1].hidden).toBe(false);
    expect(groups[2].hidden).toBe(true);
    ctx.win.close();
  });

  it('renders 4th-level pane-switcher in #ms-page-title, opens showPanePicker with + 新建窗格, and renders 54px rail radar', () => {
    const dom = new JSDOM(
      SHELL_DOM.replace(
        '<div id="ms-server-popover" hidden></div>',
        '<div id="ms-rail-radar"></div><div id="ms-server-popover" hidden></div><div id="ms-rail-radar-popover" hidden></div>',
      ),
      { url: 'http://localhost/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    loadSlots(win);
    win.eval(ROUTER);
    win.eval(STORE);
    win.eval(SHELL);

    seedLocalTmux(win.Store, {
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            {
              id: '@0',
              index: 0,
              name: 'Windows',
              active: true,
              panes: [
                { id: '%81', index: 0, command: 'claude', label: '主力窗格', active: true },
                { id: '%152', index: 1, command: 'zsh', active: false },
              ],
            },
          ],
        },
      ],
    });
    win.PanelSlots.terminalViews.register({
      id: 'workbench',
      mount: vi.fn(),
      unmount: vi.fn(),
      windowAction: () => 'open-workbench',
    });
    const workspace = win.Store.getState().entities.workspaceByServerId.local;
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0', paneId: '%81' } });
    win.AppShell.render();
    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0', paneId: '%81' });

    const topbar = win.document.getElementById('ms-topbar');
    const pageTitle = win.document.getElementById('ms-page-title');
    expect(topbar.classList.contains('has-pane-crumb')).toBe(true);
    const paneBtn = pageTitle.querySelector('.crumb-pane.crumb-trigger[data-action="pane-switcher"]');
    expect(paneBtn).not.toBeNull();
    expect(pageTitle.textContent).toBe('主力窗格');

    win.AppShell.showPanePicker(paneBtn, 'local', '$0', '@0', '%81');
    const popover = win.document.getElementById('ms-server-popover');
    expect(popover.hidden).toBe(false);
    expect(popover.dataset.pickerKind).toBe('pane');
    expect(paneBtn.getAttribute('aria-expanded')).toBe('true');
    const opts = [...popover.querySelectorAll('.crumb-option')];
    expect(opts).toHaveLength(2);
    expect(opts[0].classList.contains('is-current')).toBe(true);
    expect(opts[0].dataset.action).toBe('open-workbench');
    expect(opts[0].dataset.pane).toBe('%81');
    expect(opts[0].textContent).toContain('#1 主力窗格');
    expect(opts[1].textContent).toContain('#2 zsh');
    expect(popover.querySelector('.crumb-popover-action[data-action="new-pane"]')?.dataset.window).toBe('@0');

    // Refreshing header keeps pane-switcher rebound & expanded
    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0', paneId: '%81' });
    expect(win.document.querySelector('#ms-page-title [data-action="pane-switcher"]')?.getAttribute('aria-expanded')).toBe('true');

    // 54px rail radar populates current window and popover displays window + panes
    const radarDot = win.document.querySelector('#ms-rail-radar .radar-dot-btn');
    expect(radarDot).not.toBeNull();
    expect(radarDot.classList.contains('is-current')).toBe(true);
    expect(radarDot.dataset.locate).toBe('1');
    win.AppShell.showRailRadarPopover(radarDot, 'local', '$0', '@0');
    const radarPop = win.document.getElementById('ms-rail-radar-popover');
    expect(radarPop.hidden).toBe(false);
    expect(radarPop.textContent).toContain('Windows');
    expect(radarPop.textContent).toContain('主力窗格');
    win.AppShell.hideRailRadarPopover();
    expect(radarPop.hidden).toBe(true);
    win.close();
  });

  it('records __anymuxPendingWindowTransition for native window switches, shows distinct radar monograms, and avoids redundant agent/working labels', () => {
    const dom = new JSDOM(
      SHELL_DOM.replace(
        '<div id="ms-server-popover" hidden></div>',
        '<div id="ms-rail-radar"></div><div id="ms-server-popover" hidden></div><div id="ms-rail-radar-popover" hidden></div>',
      ),
      { url: 'http://localhost/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    loadSlots(win);
    win.eval(ROUTER);
    win.eval(STORE);
    win.eval(SHELL);

    win.AgentIcons = {
      isAgentKind: (k) => ['antigravity', 'claude', 'codex'].includes(k),
      resolveKind: (info, cmd) => (info?.agentType || (cmd === 'agy' ? 'antigravity' : cmd || 'terminal')),
      inferKind: (cmd) => (cmd === 'agy' ? 'antigravity' : cmd),
      appIcon: (k) => '<svg data-app="' + k + '"></svg>',
      paneIcon: (cmd) => '<svg data-kind="' + cmd + '"></svg>',
      windowIcon: (cmd) => '<svg data-win="' + cmd + '"></svg>',
      statusIcon: (s) => '<i data-status="' + s + '"></i>',
      formatRelativeTime: () => '刚刚',
    };
    const paneStatus = (_sid, pid) => (pid === '%1'
      ? { status: 'working', lastMessage: 'Working on task', updatedAt: Date.now() }
      : pid === '%2' ? { status: 'done', unread: true, updatedAt: Date.now() } : null);
    win.AgentStatus = {
      getPane: paneStatus,
      getWindowAgentPanes: (sid, w) => (w?.panes || [])
        .map((p) => ({ pane: p, info: paneStatus(sid, p.id) }))
        .filter((x) => x.info),
      subscribe: () => () => {},
    };

    seedLocalTmux(win.Store, {
      sessions: [
        {
          id: '$0',
          name: 'DataAnt',
          active: true,
          windows: [
            { id: '@0', index: 0, name: 'Windows', active: true, panes: [{ id: '%1', command: 'agy', active: true }] },
            { id: '@1', index: 1, name: 'tmux panel', active: false, panes: [{ id: '%2', command: 'agy', active: true }] },
          ],
        },
      ],
    });
    const workspace = win.Store.getState().entities.workspaceByServerId.local;
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@0' } });
    win.AppShell.render();

    // Collapsed radar displays recognizable window monograms instead of duplicated agent logos
    const badges = [...win.document.querySelectorAll('#ms-rail-radar .radar-window-badge')].map((b) => b.textContent);
    expect(badges).toEqual(['Wi', 'tm']);

    // Agent window row omits redundant 'agy' command label
    const firstWinCmd = win.document.querySelector('#ms-server-context .tree-window-item .cmd');
    expect(firstWinCmd).toBeNull();

    // Cross-window strip omits redundant '处理中' label for working panes
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@1' } });
    win.AppShell.render();
    const liveCue = win.document.querySelector('#ms-server-context .sb-live-item.is-working .sb-live-cue');
    expect(liveCue).toBeNull();

    // _animateTerminalWindowChange records pending native slide even when native terminal is active
    win.__anymuxNativeTerminal = true;
    const msView = win.document.getElementById('ms-view');
    const viewAnimSpy = vi.fn(() => ({ cancel: vi.fn() }));
    msView.animate = viewAnimSpy;

    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@1' });
    expect(win.__anymuxPendingWindowTransition).toMatchObject({ windowId: '@1', dir: 1 });
    expect(viewAnimSpy).not.toHaveBeenCalled();

    // Switching upward sets dir: -1, and Web mode animates #ms-view directly
    win.__anymuxNativeTerminal = false;
    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@0' });
    expect(win.__anymuxPendingWindowTransition).toMatchObject({ windowId: '@0', dir: -1 });
    expect(viewAnimSpy).toHaveBeenCalledTimes(1);
    win.close();
  });

  it('resolves window landing panes by preferred > recent > running/attention > active > panes[0] and keeps radar buttons free of data-pane', () => {
    const dom = new JSDOM(
      SHELL_DOM.replace(
        '<div id="ms-server-popover" hidden></div>',
        '<div id="ms-rail-radar"></div><div id="ms-server-popover" hidden></div><div id="ms-rail-radar-popover" hidden></div>',
      ),
      { url: 'http://localhost/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    loadSlots(win);
    win.eval(ROUTER);
    win.eval(STORE);
    win.eval(SHELL);

    const statusByPane = {
      '%5': { status: 'idle', updatedAt: 100 },
      '%84': { status: 'working', updatedAt: 200 },
      '%172': { status: 'done', unread: false, updatedAt: 300 },
      '%199': { status: 'permission', updatedAt: 400 },
    };
    win.AgentStatus = {
      getPane: (_sid, pid) => statusByPane[pid] || null,
      getWindowAgentPanes: (_sid, w) => (w?.panes || [])
        .map((p) => ({ pane: p, info: statusByPane[p.id] }))
        .filter((x) => x.info),
      subscribe: () => () => {},
    };
    win.AgentIcons = {
      isAgentKind: () => true,
      resolveKind: () => 'antigravity',
      appIcon: (k) => '<svg data-app="' + k + '"></svg>',
      statusIcon: (s) => '<i data-status="' + s + '"></i>',
      formatRelativeTime: () => 'now',
    };

    const targetWin = {
      id: '@4',
      index: 1,
      name: 'tmux panel',
      active: true,
      panes: [
        { id: '%5', index: 0, command: 'agy', active: false, label: '浏览器插件' },
        { id: '%84', index: 1, command: 'agy', active: false, label: '工作视图优化' },
        { id: '%172', index: 2, command: 'agy', active: true, label: 'markdown' },
      ],
    };
    seedLocalTmux(win.Store, {
      sessions: [{ id: '$1', name: '工作环境管理', active: true, windows: [targetWin] }],
    });

    // Priority 1: explicit preferredPaneId
    expect(win.AppShell.resolveWindowPane('local', targetWin, { preferredPaneId: '%5' })?.id).toBe('%5');

    // Priority 3 (no recent recorded yet): working pane %84 beats inactive %5 and read-done %172
    expect(win.AppShell.resolveWindowPane('local', targetWin)?.id).toBe('%84');

    // Needs_you/permission beats working
    const urgentWin = {
      ...targetWin,
      panes: [...targetWin.panes, { id: '%199', index: 3, command: 'agy', active: false }],
    };
    expect(win.AppShell.resolveWindowPane('local', urgentWin)?.id).toBe('%199');

    // When no pane is running/attention, falls back to tmux active pane (%172) before panes[0] (%5)
    statusByPane['%84'] = { status: 'idle', updatedAt: 200 };
    expect(win.AppShell.resolveWindowPane('local', targetWin)?.id).toBe('%172');

    // Priority 2: remembered leaving pane beats running/active
    win.AppShell.noteRecent({ serverId: 'local', sessionId: '$1', windowId: '@4', paneId: '%172', at: 500 });
    statusByPane['%84'] = { status: 'working', updatedAt: 600 };
    expect(win.AppShell.resolveWindowPane('local', targetWin)?.id).toBe('%172');

    // Fallback data-route in _renderWindowRow encodes the resolved pane (%172), not panes[0] (%5)
    win.Store.setSessionExpanded('local', '$1', true);
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local' } });
    win.AppShell.render();
    const rowBtn = win.document.querySelector('.tree-window-row[data-window="@4"] .tree-item');
    expect(win.Router.parse(rowBtn.dataset.route).params.paneId).toBe('%172');

    // Collapsed radar in workbench mode omits data-pane (and has no duplicate attributes)
    win.PanelSlots.terminalViews.register({
      id: 'workbench',
      mount: vi.fn(),
      unmount: vi.fn(),
      windowAction: () => 'open-workbench',
    });
    win.AppShell.render();
    const radarDot = win.document.querySelector('#ms-rail-radar .radar-dot-btn[data-window="@4"]');
    expect(radarDot).not.toBeNull();
    expect(radarDot.hasAttribute('data-pane')).toBe(false);
    win.close();
  });

  it('binds single-pane window title to window-switcher, unifies server picker & radar popover, caches recents, and preserves mobile sheet scroll', () => {
    const dom = new JSDOM(
      SHELL_DOM.replace(
        '<div id="ms-server-popover" hidden></div>',
        '<div id="ms-rail-radar"></div><div id="ms-server-popover" hidden></div><div id="ms-rail-radar-popover" hidden></div>',
      ),
      { url: 'http://localhost/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    loadSlots(win);
    win.eval(ROUTER);
    win.eval(STORE);
    win.eval(SHELL);
    win.eval(SERVERS);

    seedLocalTmux(win.Store, {
      sessions: [{
        id: '$0',
        name: 'Work',
        active: true,
        windows: [
          { id: '@1', index: 0, name: 'zsh', active: true, panes: [{ id: '%1', index: 0, command: 'zsh', title: 'zsh', active: true }] },
          {
            id: '@2',
            index: 1,
            name: 'many',
            active: false,
            panes: [
              { id: '%10', index: 0, label: 'Alpha', active: true },
              { id: '%11', index: 1, command: 'node' },
              { id: '%12', index: 2 },
              { id: '%13', index: 3, label: 'Delta' },
              { id: '%14', index: 4, label: 'Echo' },
              { id: '%15', index: 5, label: 'Foxtrot' },
            ],
          },
        ],
      }],
    });
    const workspace = win.Store.getState().entities.workspaceByServerId.local;
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%1' } });
    win.AppShell.render();
    win.AppShell.setTerminalHeader('local', workspace, { sessionId: '$0', windowId: '@1', paneId: '%1' });

    // Single-pane matching window name uses window-switcher instead of 1-item pane-switcher
    const titleBtn = win.document.querySelector('#ms-page-title button');
    expect(titleBtn.dataset.action).toBe('window-switcher');
    expect(titleBtn.getAttribute('aria-label')).toBe('切换窗口，当前 zsh');
    expect(titleBtn.hasAttribute('data-pane')).toBe(false);

    // .tree-view-toggle uses type="button", accessible worktree-grouping label, and SVG icon
    const wtBtn = win.document.querySelector('.tree-view-toggle');
    expect(wtBtn.getAttribute('type')).toBe('button');
    expect(wtBtn.getAttribute('aria-label')).toBe('按工作区/Worktree 分组');
    expect(wtBtn.title).toBe('按工作区/Worktree 分组');
    expect(wtBtn.querySelector('svg.tree-act-svg')).not.toBeNull();
    expect(wtBtn.textContent).not.toContain('⎇');

    // Unified showServerPicker uses .is-crumb-menu / .crumb-option / .crumb-popover-footer and focuses current option
    const anchor = win.document.querySelector('.sidebar-toggle');
    win.AppShell.showServerPicker(anchor);
    const popover = win.document.getElementById('ms-server-popover');
    expect(popover.classList.contains('is-crumb-menu')).toBe(true);
    const serverOpt = popover.querySelector('.crumb-option.server-option');
    expect(serverOpt).not.toBeNull();
    expect(serverOpt.getAttribute('type')).toBe('button');
    expect(win.document.activeElement).toBe(serverOpt);
    expect(popover.querySelector('.crumb-popover-footer .crumb-popover-action[data-route="#/servers"]')).not.toBeNull();
    expect(popover.querySelector('[style*="padding:7px"]')).toBeNull();
    win.AppShell.hideServerPicker();

    // Radar dot omits duplicate title, includes aria-describedby, and radar popover renders clickable buttons + overflow count
    const radarDot = win.document.querySelector('#ms-rail-radar .radar-dot-btn');
    expect(radarDot.hasAttribute('title')).toBe(false);
    expect(radarDot.getAttribute('aria-describedby')).toBe('ms-rail-radar-popover');
    win.AppShell.showRailRadarPopover(radarDot, 'local', '$0', '@2');
    const radarPop = win.document.getElementById('ms-rail-radar-popover');
    const radarRows = [...radarPop.querySelectorAll('button.rail-radar-row')];
    expect(radarRows).toHaveLength(4);
    expect(radarRows[0].dataset.route).toContain('%2510');
    expect(radarRows[2].textContent.trim()).toBe('窗格 3');
    expect(radarPop.querySelector('.rail-radar-more')?.textContent).toBe('+2 个窗格');

    // Active settings nav item has aria-current="page" and type="button"
    win.Store.setRoute({ name: 'settings', params: {} });
    win.AppShell.render();
    const activeSetting = win.document.querySelector('.settings-nav-item.selected');
    expect(activeSetting.getAttribute('aria-current')).toBe('page');
    expect(activeSetting.getAttribute('type')).toBe('button');

    // _recentAll caches localStorage reads in memory and invalidates on storage event
    const getSpy = vi.spyOn(win.Storage.prototype, 'getItem');
    win.AppShell._recentCache = null;
    win.AppShell.recentPaneFor('local', '@1');
    win.AppShell.recentPaneFor('local', '@2');
    win.AppShell.recentTargets();
    expect(getSpy).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new win.Event('storage'));
    win.AppShell.recentTargets();
    expect(getSpy).toHaveBeenCalledTimes(2);
    getSpy.mockRestore();

    // Mobile workspace sheet omits filler subtitle, diffs tree HTML, and preserves scrollTop
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%1' } });
    win.AppShell.openMobileWorkspaceSheet();
    const sheet = win.document.getElementById('ms-mobile-workspace-sheet');
    expect(sheet.textContent).not.toContain('选择窗口，继续工作');
    const mTree = win.document.getElementById('ms-mobile-workspace-tree');
    const firstRow = mTree.querySelector('.tree-window-row');
    mTree.scrollTop = 120;
    win.AppShell.render();
    expect(mTree.querySelector('.tree-window-row')).toBe(firstRow);
    expect(mTree.scrollTop).toBe(120);

    // Empty sidebar tree offers direct + 新建会话 CTA
    seedLocalTmux(win.Store, { sessions: [] });
    win.AppShell.render();
    expect(win.document.querySelector('#ms-server-context .workspace-missing [data-action="new-session"]')).not.toBeNull();
    win.close();
  });

  it('syncs platform-aware shortcut hints, avoids pane picker numbering dissonance, traps drag exclusions, persists collapsible worktree groups, and expands matching sessions during mobile search', () => {
    const html = SHELL_DOM
      .replace('</body>', '<button class="nav-rail-search" title="⌘K"><kbd>⌘K</kbd></button></body>');
    const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window;
    Object.defineProperty(win.navigator, 'platform', { value: 'Linux x86_64', configurable: true });
    Object.defineProperty(win.navigator, 'userAgent', { value: 'Mozilla/5.0 (X11; Linux x86_64)', configurable: true });
    loadSlots(win);
    win.eval(ROUTER);
    win.eval(STORE);
    win.eval(SHELL);
    win.eval(SERVERS);

    // 1. Platform-aware shortcut hint updates ⌘K -> Ctrl+K on Linux/Windows
    win.AppShell.applyUiPrefs();
    expect(win.document.querySelector('.nav-rail-search kbd').textContent).toBe('Ctrl+K');
    expect(win.document.querySelector('.nav-rail-search').title).toContain('Ctrl+K');

    // 2. showPanePicker avoids "#3 窗格 2" dissonance for unnamed 0-indexed panes
    seedLocalTmux(win.Store, {
      sessions: [{
        id: '$0',
        name: 'Alpha',
        active: true,
        windows: [
          {
            id: '@1',
            index: 0,
            name: 'dev',
            cwd: '/repos/app',
            active: true,
            panes: [
              { id: '%1', index: 0, label: '主力', active: true },
              { id: '%2', index: 1, command: 'zsh' },
              { id: '%3', index: 2 },
            ],
          },
        ],
      }, {
        id: '$1',
        name: 'CollapsedSession',
        active: false,
        windows: [
          { id: '@9', index: 0, name: 'deploy-prod', cwd: '/repos/ops', active: false, panes: [{ id: '%9', index: 0, command: 'ssh' }] },
        ],
      }],
    });
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%1' } });
    win.AppShell.render();
    const anchor = win.document.querySelector('.sidebar-toggle');
    win.AppShell.showPanePicker(anchor, 'local', '$0', '@1', '%1');
    const paneOptions = [...win.document.querySelectorAll('#ms-server-popover .crumb-option')].map((el) => el.textContent.trim());
    expect(paneOptions[0]).toContain('#1');
    expect(paneOptions[0]).toContain('主力');
    expect(paneOptions[2]).toContain('#3');
    expect(paneOptions[2]).not.toContain('窗格 2');
    win.AppShell.hideServerPicker();

    // 3. Worktree grouping persists and group headers collapse/expand
    win.AppShell.setSidebarCollapsed(false);
    win.AppShell.setWorktreeGrouping(true);
    expect(win.localStorage.getItem('anymux_worktree_grouping_v1')).toBe('1');
    const wtToggle = win.document.querySelector('[data-worktree-toggle]');
    expect(wtToggle).not.toBeNull();
    expect(wtToggle.getAttribute('aria-expanded')).toBe('true');
    const groupKey = wtToggle.dataset.worktreeToggle;
    win.AppShell.toggleWorktreeGroup(groupKey);
    expect(win.document.querySelector(`[data-worktree-toggle="${groupKey}"]`).getAttribute('aria-expanded')).toBe('false');
    expect(JSON.parse(win.localStorage.getItem('anymux_worktree_collapsed_v1'))[groupKey]).toBe(true);
    win.AppShell.setWorktreeGrouping(false);

    // 4. Mobile workspace filter auto-expands collapsed sessions and shows empty state on 0 matches
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    win.AppShell.openMobileWorkspaceSheet();
    const collapsedToggle = win.document.querySelector('#ms-mobile-workspace-tree [data-session-toggle="$1"]');
    const collapsedGroup = collapsedToggle.closest('.tree-session-group');
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(collapsedGroup.querySelector('.tree-window-list')).toBeNull();
    const filterInput = win.document.getElementById('ms-mobile-workspace-filter');
    filterInput.value = 'deploy-prod';
    filterInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(collapsedGroup.querySelector('.tree-window-list[data-filter-expanded="1"]')).not.toBeNull();
    expect(collapsedGroup.querySelector('.tree-window-row[data-window="@9"]').hidden).toBe(false);

    // Zero matches renders clean empty state
    filterInput.value = 'zzz-no-such-window';
    filterInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    const emptyEl = win.document.querySelector('#ms-mobile-workspace-tree .ms-mobile-filter-empty');
    expect(emptyEl).not.toBeNull();
    expect(emptyEl.hidden).toBe(false);

    // Clearing query restores collapsed state and removes empty state
    filterInput.value = '';
    filterInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(collapsedGroup.querySelector('.tree-window-list[data-filter-expanded="1"]')).toBeNull();
    expect(win.document.querySelector('#ms-mobile-workspace-tree .ms-mobile-filter-empty')).toBeNull();
    win.AppShell.closeMobileWorkspaceSheet();
    win.close();
  });

  it('drops native titlebar drag region while .am-roster-popover or .blk-picker-overlay is open', async () => {
    const dom = new JSDOM('<header class="workspace-chrome"><div id="ms-topbar"></div></header>', {
      url: 'http://localhost/', runScripts: 'outside-only',
    });
    const win = dom.window;
    win.document.querySelector('header').getBoundingClientRect = () => ({ height: 44, top: 0 });
    const messages = [];
    win.webkit = { messageHandlers: { anymuxAction: { postMessage: (msg) => messages.push(msg) } } };
    win.requestAnimationFrame = (cb) => { cb(); return 1; };
    win.eval(SHELL);

    const roster = win.document.createElement('div');
    roster.className = 'am-roster-popover';
    win.document.body.appendChild(roster);
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0 });
    roster.remove();
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 44 });

    const pickerOverlay = win.document.createElement('div');
    pickerOverlay.className = 'blk-picker-overlay';
    win.document.body.appendChild(pickerOverlay);
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0 });
    pickerOverlay.remove();
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 44 });

    // Round 4/5: .blk-dialog-overlay, .fp-svg-dialog, .fp-colfilter-pop, .fp-menu, .pane-git-popover, .perf-popover & #ms-sidebar-context-menu drop drag height to 0
    for (const cls of ['blk-dialog-overlay', 'fp-svg-dialog', 'fp-colfilter-pop', 'fp-menu', 'pane-git-popover', 'perf-popover']) {
      const el = win.document.createElement('div');
      el.className = cls;
      win.document.body.appendChild(el);
      await Promise.resolve();
      expect(messages.at(-1), cls).toMatchObject({ height: 0 });
      el.remove();
      await Promise.resolve();
      expect(messages.at(-1), cls).toMatchObject({ height: 44 });
    }
    const ctxMenu = win.document.createElement('div');
    ctxMenu.id = 'ms-sidebar-context-menu';
    ctxMenu.hidden = true;
    win.document.body.appendChild(ctxMenu);
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 44 });
    ctxMenu.hidden = false;
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 0 });
    ctxMenu.hidden = true;
    await Promise.resolve();
    expect(messages.at(-1)).toMatchObject({ height: 44 });
    ctxMenu.remove();

    dom.window.close();
  });

  it('skips sidebar tree rebuild while collapsed, skips _renderMobile on desktop, and avoids subtree:true on document.body', async () => {
    const ctx = loadShell();
    const { win, Shell, Store, document: doc } = ctx;
    Object.defineProperty(win, 'innerWidth', { value: 1280, configurable: true });
    seedLocalTmux(Store);
    const syncAttention = vi.fn();
    win.NotificationPanel = { syncAttention };

    // Collapsing sidebar skips rebuilding tree while collapsed
    Shell.setSidebarCollapsed(true);
    const ctxEl = doc.getElementById('ms-server-context');
    ctxEl.innerHTML = '<div id="stale-marker"></div>';
    Shell.render();
    expect(doc.getElementById('stale-marker')).not.toBeNull();

    // Expanding sidebar immediately rebuilds tree and syncs attention
    Shell.setSidebarCollapsed(false);
    expect(doc.getElementById('stale-marker')).toBeNull();
    expect(ctxEl.querySelectorAll('.tree-window-row').length).toBeGreaterThan(0);
    expect(syncAttention).toHaveBeenCalled();

    // Desktop viewport skips _renderMobile when sheet is closed
    const mobileTitle = doc.getElementById('ms-mobile-title');
    mobileTitle.textContent = 'untouched-desktop';
    Shell.render();
    expect(mobileTitle.textContent).toBe('untouched-desktop');
    win.close();

    // Titlebar MutationObserver never observes document.body with subtree: true
    const observeCalls = [];
    const dom2 = new JSDOM('<header class="workspace-chrome"><div id="ms-topbar"></div></header><div id="ms-view"></div>', {
      url: 'http://localhost/', runScripts: 'outside-only',
    });
    const w2 = dom2.window;
    w2.document.querySelector('header').getBoundingClientRect = () => ({ height: 44, top: 0 });
    const OrigMO = w2.MutationObserver;
    w2.MutationObserver = function TrackedMO(cb) {
      const inner = new OrigMO(cb);
      return {
        observe(target, opts) {
          observeCalls.push({ target, opts });
          return inner.observe(target, opts);
        },
        disconnect() { return inner.disconnect(); },
        takeRecords() { return inner.takeRecords(); },
      };
    };
    const msgs = [];
    w2.webkit = { messageHandlers: { anymuxAction: { postMessage: (m) => msgs.push(m) } } };
    w2.requestAnimationFrame = (cb) => { cb(); return 1; };
    w2.eval(SHELL);

    expect(observeCalls.some((c) => c.target === w2.document.body && c.opts?.subtree === true)).toBe(false);
    const countBefore = msgs.length;
    // Terminal output mutations inside #ms-view must NOT trigger syncTitlebar
    w2.document.getElementById('ms-view').appendChild(w2.document.createElement('span'));
    await Promise.resolve();
    expect(msgs.length).toBe(countBefore);
    dom2.window.close();
  });
});
