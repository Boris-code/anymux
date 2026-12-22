import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { BLOCKS, WORKSPACE_BLOCKS } from '../helpers/blocks.js';

const INSTANCE = '1873:1700000000';
const PREVIEW = fs.readFileSync('plugins/files/client/js/file-preview.js', 'utf8');
const HOST = fs.readFileSync('plugins/ui/client/js/block-host.js', 'utf8');
const CSS = fs.readFileSync('plugins/ui/client/css/blocks.css', 'utf8');

const COMMIT = 'c1c1c1c1c1c1c1c1';
const NOTES_DIFF = 'diff --git a/notes.md b/notes.md\nindex 1..2 100644\n--- a/notes.md\n+++ b/notes.md\n@@ -1,2 +1,2 @@\n-# One\n+# Two\n same\n';
const LOGO_DIFF = 'diff --git a/logo.png b/logo.png\nnew file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and b/logo.png differ\n';
const OLD_DIFF = 'diff --git a/old.txt b/old.txt\ndeleted file mode 100644\nindex 3..0000000\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n';
const NEW_DIFF = 'diff --git a/new.txt b/new.txt\nnew file mode 100644\nindex 0000000..4\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n';

let dom;
afterEach(() => dom?.window.close());

/** The real file preview, BlockHost and Git block, with the git API answered here. */
function setup(answers = {}) {
  dom = new JSDOM(
    '<!doctype html><body><div class="ms-app mode-terminal"><main class="ms-main"><div class="terminal-view"></div></main></div></body>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  const win = dom.window;
  const doc = win.document;
  Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
  win.HTMLElement.prototype.scrollIntoView = () => {};
  win.Api ={ activeServerId: () => 'local', nodeUrl: (_id, path) => '/n/x' + path };
  win.Auth = { headers: () => ({}), wsTokenParam: () => 'token=t' };
  win.fetch = vi.fn(() => Promise.reject(new Error('the preview is stubbed')));
  win.eval(PREVIEW);
  win.eval(HOST);
  win.eval(BLOCKS);
  win.TerminalTarget = { serverId: 'local', sessionId: '$0', windowId: '@0' };
  win.state = { currentPane: '%1' };
  win.FilePreview.switchDockContext('local', '@0', INSTANCE);

  const status = {
    root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false, head: { hash: 'h', subject: 's' },
    files: [
      { path: 'logo.png', staged: true, unstaged: false, index: 'A', worktree: ' ' },
      { path: 'notes.md', staged: false, unstaged: true, index: ' ', worktree: 'M' },
      { path: 'new.txt', staged: false, unstaged: true, untracked: true, index: '?', worktree: '?' },
    ],
  };
  const diffs = { 'logo.png': LOGO_DIFF, 'notes.md': NOTES_DIFF, 'new.txt': NEW_DIFF };
  // A path listed here fails with that error until it is taken out again.
  const fail = {};
  const get = vi.fn(async (path, query) => {
    if (fail[path]) throw fail[path];
    if (answers[path]) return answers[path](query);
    if (path === '/api/git/status') return JSON.parse(JSON.stringify(status));
    if (path === '/api/git/diff') return { diff: diffs[query.file] };
    if (path === '/api/git/log') {
      return { rows: [{ graph: '* ', commit: { hash: COMMIT, short: 'c1c1c1c', refs: [], subject: 'second', author: 'T', date: 'now' } }] };
    }
    if (path === '/api/git/show') {
      return {
        diff: COMMIT + '\nT <t@e>\nnow\n\nsecond\n\n' + NOTES_DIFF + LOGO_DIFF + OLD_DIFF,
        files: [
          { path: 'notes.md', from: null, status: 'M', added: 1, removed: 1, binary: false },
          { path: 'logo.png', from: null, status: 'A', added: 0, removed: 0, binary: true },
          { path: 'old.txt', from: null, status: 'D', added: 0, removed: 1, binary: false },
        ],
      };
    }
    if (path === '/api/git/file') return { isText: query.file !== 'logo.png', isImage: query.file === 'logo.png', content: 'text of ' + query.rev, size: 3, tooLarge: false };
    throw new Error('Unexpected ' + path);
  });
  const send = vi.fn(async () => ({}));
  win.Blocks.ui.client = () => ({ get, send, url: (path) => '/n/x' + path });
  win.eval(WORKSPACE_BLOCKS);
  const renderInto = vi.fn(async (box, source) => {
    box.textContent = 'rendered ' + (source.name || source.path);
    return true;
  });
  win.FilePreview.renderInto = renderInto;
  win.BlockHost.open('git', { path: '/repo' });
  const frame = () => win.BlockHost._test.instances()[0].frame;
  const press = (label, scope = frame()) => {
    const target = [...scope.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
    if (!target) throw new Error('no button ' + label);
    target.click();
    return target;
  };
  const buttonFor = (label, scope = frame()) => [...scope.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
  const fileQueries = () => get.mock.calls.filter(([path]) => path === '/api/git/file').map(([, query]) => query);
  return { win, doc, get, send, frame, press, buttonFor, renderInto, fileQueries, status, fail };
}

const settled = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setTimeout(resolve, 0); }); };

describe('agent commit previews', () => {
  it('keeps the latest received delivery when an older source lookup finishes late', async () => {
    let finishLookup;
    const pending = new Promise(resolve => { finishLookup = resolve; });
    const workspace = { instanceId: INSTANCE, sessions: [{ id: '$0', windows: [{ id: '@0', panes: [{ id: '%1' }] }] }] };
    const { win } = setup({ '/api/workspace': () => pending }); await settled();
    win.AppShell = { workspace: () => null };
    win.eval(fs.readFileSync('plugins/notifications/client/js/notifications.js', 'utf8'));
    const arrive = commit => win.PanelSlots.openers.get('open-git').run({ serverId: 'local', path: '/repo', paneId: '%1',
      windowId: '@0', instanceId: INSTANCE, commit, activate: false });
    const older = arrive('aaaaaaaaaaaaaaaa');
    win.AppShell.workspace = () => workspace;
    await arrive('bbbbbbbbbbbbbbbb');
    finishLookup(workspace); await older;
    const notices = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(notices.map(notice => notice.commit)).toEqual(['bbbbbbbbbbbbbbbb']);
    expect(win.NotificationPanel.unreadCount()).toBe(1);
  });

  it('only merges a background arrival and loads the exact latest commit on View', async () => {
    const { win, doc, get, frame } = setup({
      '/api/workspace': () => ({ instanceId: INSTANCE, sessions: [{ id: '$0', windows: [{ id: '@0', panes: [{ id: '%1' }] }] }] }),
      '/api/git/log': query => ({ rows: [{ graph: '* ', commit: { hash: query.commit || COMMIT, short: 'commit', refs: [], subject: 'subject', author: 'T', date: 'now' } }] }),
    });
    await settled();
    win.eval(fs.readFileSync('plugins/notifications/client/js/notifications.js', 'utf8'));
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    const card = frame().querySelector('.git-commit-card');
    const draft = frame().querySelector('textarea'); draft.value = 'unfinished';
    await new Promise((resolve) => setTimeout(resolve, 40));
    const input = doc.createElement('input'); doc.body.appendChild(input); input.focus();
    const before = get.mock.calls.length;
    const arrive = hash => win.PanelSlots.openers.get('open-git').run({ serverId: 'local', path: '/repo', paneId: '%1',
      windowId: '@0', instanceId: INSTANCE, commit: hash, activate: false });
    await arrive('bbbbbbbbbbbbbbbb'); await arrive('dddddddddddddddd'); await arrive('dddddddddddddddd');
    await settled();
    expect(get.mock.calls.slice(before).filter(([path]) => path.startsWith('/api/git/'))).toEqual([]);
    expect(frame().querySelector('.git-commit-card')).toBe(card);
    expect(draft.value).toBe('unfinished'); expect(doc.activeElement).toBe(input);
    expect(win.BlockHost._test.instances()).toHaveLength(1);
    win.NotificationPanel.render();
    expect(doc.querySelectorAll('.notification-item')).toHaveLength(1);
    doc.querySelector('.notification-item').click(); await settled();
    expect(get).toHaveBeenCalledWith('/api/git/show', expect.objectContaining({ commit: 'dddddddddddddddd' }));
    expect(draft.value).toBe('unfinished');
  });

  it('keeps a collapsed dock and never creates a Git block for background requests to another window', async () => {
    const { win, doc, get } = setup(); await settled();
    win.AppShell = { workspace: () => ({ instanceId: INSTANCE, sessions: [{ id: '$0', windows: [
      { id: '@0', panes: [{ id: '%1' }] }, { id: '@2', panes: [{ id: '%7' }] },
    ] }] }) };
    win.eval(fs.readFileSync('plugins/notifications/client/js/notifications.js', 'utf8'));
    win.FilePreview.blockDock.hide();
    const before = get.mock.calls.length;
    await win.PanelSlots.openers.get('open-git').run({ serverId: 'local', path: '/repo', paneId: '%7', commit: COMMIT, activate: false });
    expect(doc.body.classList.contains('fp-side-open')).toBe(false);
    expect(win.BlockHost._test.instances()).toHaveLength(1);
    const key = 'anymux_window_blocks_v1:' + encodeURIComponent(['local', INSTANCE, '@2'].join('\0'));
    expect(win.localStorage.getItem(key)).toBeNull();
    await win.FilePreview.switchDockContext('local', '@2', INSTANCE); await settled();
    expect(get.mock.calls.slice(before).filter(([path]) => path.startsWith('/api/git/'))).toEqual([]);
    expect(doc.querySelector('.blk-frame')).toBeNull();
    win.NotificationPanel.render(); expect(doc.querySelectorAll('.notification-item')).toHaveLength(1);
  });

  it('acknowledges the exact commit when it becomes visible without clicking its notification', async () => {
    const { win } = setup(); await settled();
    win.eval(fs.readFileSync('plugins/notifications/client/js/notifications.js', 'utf8'));
    win.NotificationPanel.addPreview({ id: 'viewed-commit', type: 'git', path: '/repo', commit: COMMIT, serverId: 'local',
      target: { instanceId: INSTANCE, windowId: '@0' } });
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    expect(win.NotificationPanel.unreadCount()).toBe(0);
  });

  it('keeps a failed commit preview unread after View opens its frame', async () => {
    const { win, doc } = setup({
      '/api/workspace': () => ({ instanceId: INSTANCE, sessions: [{ id: '$0', windows: [{ id: '@0', panes: [{ id: '%1' }] }] }] }),
      '/api/git/show': () => Promise.reject(new Error('offline')),
    }); await settled();
    win.eval(fs.readFileSync('plugins/notifications/client/js/notifications.js', 'utf8'));
    win.NotificationPanel.addPreview({ id: 'failed-commit', type: 'git', path: '/repo', commit: COMMIT, serverId: 'local',
      target: { instanceId: INSTANCE, windowId: '@0' } });
    win.NotificationPanel.render();
    doc.querySelector('.notification-item').click(); await settled();
    expect(doc.querySelector('.git-commit-card')).toBeNull();
    expect(win.NotificationPanel.unreadCount()).toBe(1);
  });

  it('keeps docked Git to its existing toolbar and puts window actions in More', async () => {
    const { win, doc } = setup(); await settled();
    const style = doc.createElement('style'); style.textContent = CSS; doc.head.appendChild(style);
    const header = () => doc.querySelector('.blk-frame > .blk-frame-head');
    expect(win.getComputedStyle(header()).display).toBe('none');
    expect(doc.querySelector('.fp-dock-actions')).toBeNull();
    const menu = doc.querySelector('.git-bar .blk-window-menu');
    const summary = menu.querySelector('summary');
    const action = (label) => [...menu.querySelectorAll('button')].find((b) => b.textContent === label);
    summary.click(); expect(menu.open).toBe(true);
    menu.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.open).toBe(false);
    expect(doc.querySelector('.fp-dock')).not.toBeNull();
    summary.click(); doc.querySelector('.git-message').dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    expect(menu.open).toBe(false);

    summary.click(); action('浮动窗口').click();
    expect(menu.open).toBe(false);
    expect(win.getComputedStyle(header()).display).toBe('flex');
    doc.querySelector('.blk-mode-float [aria-label="停靠到右侧"]').click();
    summary.click(); action('最大化').click();
    expect(doc.querySelector('.ms-main > .blk-mode-max')).not.toBeNull();
    doc.querySelector('.blk-mode-max [aria-label="还原（Esc）"]').click();
    expect(win.getComputedStyle(header()).display).toBe('none');
    summary.click(); action('隐藏右侧边栏（Esc）').click();
    expect(doc.querySelector('.fp-dock')).toBeNull();
    doc.querySelector('.fp-dock-restore').click();
    expect(doc.querySelector('.blk-window-menu')).toBe(menu);
  });
  it('opens the requested commit directly, retaining the repository draft', async () => {
    const { win, doc, get, frame } = setup();
    await settled();
    const draft = frame().querySelector('textarea');
    draft.value = 'unfinished message';
    await new Promise((resolve) => setTimeout(resolve, 40));
    const input = doc.createElement('input'); doc.body.appendChild(input); input.focus();
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    expect(frame().querySelector('textarea').value).toBe('unfinished message');
    expect(frame().querySelector('.git-history').hidden).toBe(false);
    const logCall = get.mock.calls.filter(([path]) => path === '/api/git/log').at(-1);
    expect(logCall[1]).not.toHaveProperty('commit');
    expect(get).toHaveBeenCalledWith('/api/git/show', expect.objectContaining({ commit: COMMIT }));
    expect(doc.activeElement).toBe(input);
    expect(win.BlockHost._test.instances()).toHaveLength(1);
  });

  it('saves an arrival in the source window without opening it in the window on screen', async () => {
    const { win, doc, get, frame } = setup();
    await settled();
    frame().querySelector('textarea').value = 'current draft';
    const result = win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@2' });
    expect(result).toBe('queued');
    expect(win.BlockHost._test.instances()).toHaveLength(1);
    expect(get.mock.calls.filter(([path]) => path === '/api/git/show')).toHaveLength(0);
    const saved = JSON.parse(win.localStorage.getItem('anymux_window_blocks_v1:' + encodeURIComponent(['local', INSTANCE, '@2'].join('\0'))));
    expect(saved.blocks[0]).toMatchObject({ params: { commit: COMMIT }, unread: true });
    win.FilePreview.switchDockContext('local', '@2', INSTANCE);
    await new Promise((resolve) => setTimeout(resolve, 850)); await settled();
    expect(get).toHaveBeenCalledWith('/api/git/show', expect.objectContaining({ commit: COMMIT }));
    expect(doc.querySelector('.fp-dock-tab-item.is-new')).not.toBeNull();
    win.FilePreview.switchDockContext('local', '@0', INSTANCE);
    expect(frame().querySelector('textarea').value).toBe('current draft');
  });

  it('keeps a collapsed dock collapsed, then marks the commit as viewed on explicit expansion', async () => {
    const { win, doc } = setup(); await settled();
    win.FilePreview.blockDock.hide();
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    expect(doc.body.classList.contains('fp-side-open')).toBe(false);
    expect(doc.querySelector('.fp-dock-restore').classList.contains('has-unread')).toBe(true);
    doc.querySelector('.fp-dock-restore').click();
    expect(doc.querySelector('.fp-dock-tab-new')).not.toBeNull();
    const key = 'anymux_window_blocks_v1:' + encodeURIComponent(['local', INSTANCE, '@0'].join('\0'));
    expect(JSON.parse(win.localStorage.getItem(key)).blocks[0].unread).toBe(false);
  });

  it('preserves the file modal and typing focus while the commit arrives', async () => {
    const { win, doc } = setup(); await settled();
    win.fetch = vi.fn(async (url) => ({ status: 200, json: async () => ({ success: true, data: String(url).includes('/info')
      ? { absPath: '/notes.txt', name: 'notes.txt', isText: true, language: 'text', size: 5 }
      : { content: 'notes', language: 'text' } }) }));
    await win.FilePreview.openFile('/notes.txt');
    const modal = doc.querySelector('.fp-overlay:not(.fp-dock)');
    expect(modal).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const typing = doc.createElement('input'); doc.body.appendChild(typing); typing.focus();
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    expect(modal.isConnected).toBe(true);
    expect(doc.activeElement).toBe(typing);
    win.FilePreview.closeModal(); await settled();
    expect(doc.querySelector('.git-commit-card')).not.toBeNull();
  });

  it('handles the status event with the source server and retains a reopenable notice', async () => {
    const { win } = setup(); await settled();
    win.AppShell = { workspace: () => ({ instanceId: INSTANCE, sessions: [{ id: '$1', name: 'source', windows: [
      { id: '@2', index: 2, panes: [{ id: '%7' }] },
    ] }] }) };
    const addPreview = vi.fn(); win.NotificationPanel = { addPreview };
    await win.PanelSlots.openers.get('open-git').run({ serverId: 'remote', path: '/repo', paneId: '%7', commit: COMMIT });
    expect(addPreview).toHaveBeenCalledWith(expect.objectContaining({ type: 'git', serverId: 'remote', commit: COMMIT,
      target: expect.objectContaining({ windowId: '@2', serverId: 'remote' }) }), expect.any(Function));
    expect(win.BlockHost._test.instances()).toHaveLength(1);
  });

  it('routes a commit to its validated window when the source pane is unknown', async () => {
    const { win } = setup(); await settled();
    win.AppShell = { workspace: () => ({ instanceId: INSTANCE, sessions: [{ id: '$1', windows: [
      { id: '@2', panes: [{ id: '%7' }] },
    ] }] }) };
    const addPreview = vi.fn(); win.NotificationPanel = { addPreview };
    await win.PanelSlots.openers.get('open-git').run({ serverId: 'local', path: '/repo', paneId: null, windowId: '@2', instanceId: INSTANCE, commit: COMMIT });
    expect(addPreview.mock.calls[0][0].target).toMatchObject({ windowId: '@2', paneId: null });
    const key = 'anymux_window_blocks_v1:' + encodeURIComponent(['local', INSTANCE, '@2'].join('\0'));
    expect(JSON.parse(win.localStorage.getItem(key)).blocks[0].params.commit).toBe(COMMIT);
  });

  it('retains unread state in a hidden browser and highlights it when the browser returns', async () => {
    const { win, doc } = setup(); await settled();
    Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    const key = 'anymux_window_blocks_v1:' + encodeURIComponent(['local', INSTANCE, '@0'].join('\0'));
    expect(JSON.parse(win.localStorage.getItem(key)).blocks[0].unread).toBe(true);
    Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
    expect(JSON.parse(win.localStorage.getItem(key)).blocks[0].unread).toBe(false);
    expect(doc.querySelector('.fp-dock-tab-item.is-new')).not.toBeNull();
  });

  it('selects an arriving Git commit ahead of a restored file tab', async () => {
    const { win, doc } = setup(); await settled();
    win.fetch = vi.fn(async (url) => ({ status: 200, json: async () => ({ success: true, data: String(url).includes('/info')
      ? { absPath: '/notes.txt', name: 'notes.txt', isText: true, language: 'text', size: 5 }
      : { content: 'notes', language: 'text' } }) }));
    const scope = ['local', INSTANCE, '@2'].join('\0');
    win.localStorage.setItem('tmux_file_preview_dock_v4:' + encodeURIComponent(scope), JSON.stringify({
      version: 1, tabs: [{ path: '/notes.txt', paneId: '%7', source: { serverId: 'local' } }], activePath: '/notes.txt', hidden: false,
    }));
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@2' });
    await win.FilePreview.switchDockContext('local', '@2', INSTANCE); await settled();
    await new Promise((resolve) => setTimeout(resolve, 850)); await settled();
    expect(doc.querySelectorAll('.fp-dock-tab-item')).toHaveLength(2);
    expect(doc.querySelector('.fp-dock-tab-item.active').textContent).toContain('repo');
  });

  it('reveals a commit sheet after asynchronous notice navigation on mobile', async () => {
    const { win, doc, get } = setup(); await settled();
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    const workspace = { instanceId: INSTANCE, sessions: [{ id: '$1', windows: [{ id: '@2', panes: [{ id: '%7' }] }] }] };
    get.mockImplementation(async (path) => path === '/api/workspace' ? workspace : { root: '/repo', files: [], head: null });
    win.Router = { go() { win.setTimeout(() => win.FilePreview.switchDockContext('local', '@2', INSTANCE), 25); } };
    await win.Blocks.openGitNotice({ serverId: 'local', path: '/repo', commit: COMMIT, target: { instanceId: INSTANCE, windowId: '@2' } });
    expect(doc.querySelector('.blk-mode-sheet')).not.toBeNull();
    expect(doc.body.classList.contains('blk-sheet-open')).toBe(true);
  });

  it('defers a mobile arrival without opening or locking the terminal', async () => {
    const { win, doc } = setup(); await settled();
    Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
    await win.FilePreview.switchDockContext('local', '@2', INSTANCE);
    win.BlockHost.openInWindow('git', { path: '/repo', commit: COMMIT }, { serverId: 'local', instanceId: INSTANCE, windowId: '@2' });
    expect(doc.body.classList.contains('blk-sheet-open')).toBe(false);
    expect(doc.querySelector('.blk-mode-sheet')).toBeNull();
  });

  it('waits for saved file tabs to finish restoring before revealing a notice', async () => {
    const workspace = { instanceId: INSTANCE, sessions: [{ id: '$1', windows: [{ id: '@2', panes: [{ id: '%7' }] }] }] };
    const { win, doc } = setup({ '/api/workspace': () => workspace }); await settled();
    win.fetch = vi.fn(async (url) => {
      const info = String(url).includes('/info');
      if (info) await new Promise((resolve) => setTimeout(resolve, 200));
      return { status: 200, json: async () => ({ success: true, data: info
        ? { absPath: '/notes.txt', name: 'notes.txt', isText: true, language: 'text', size: 5 }
        : { content: 'notes', language: 'text' } }) };
    });
    const key = 'tmux_file_preview_dock_v4:' + encodeURIComponent(['local', INSTANCE, '@2'].join('\0'));
    win.localStorage.setItem(key, JSON.stringify({ version: 1, tabs: [{ path: '/notes.txt', paneId: '%7' }], activePath: '/notes.txt', hidden: false }));
    let switching;
    win.Router = { go() { win.setTimeout(() => { switching = win.FilePreview.switchDockContext('local', '@2', INSTANCE); }, 25); } };
    await win.Blocks.openGitNotice({ serverId: 'local', path: '/repo', commit: COMMIT, target: { instanceId: INSTANCE, windowId: '@2' } });
    await switching;
    expect(doc.querySelectorAll('.fp-dock-tab-item')).toHaveLength(2);
    expect(JSON.parse(win.localStorage.getItem(key)).tabs.map((tab) => tab.path)).toContain('/notes.txt');
  });

  it('jumps directly to the source pane of a Git/WORKTREE notice instead of the first pane of its window', async () => {
    const workspace = {
      instanceId: INSTANCE,
      sessions: [{ id: '$1', windows: [{ id: '@2', panes: [{ id: '%10' }, { id: '%11' }, { id: '%15' }] }] }],
    };
    const { win } = setup({ '/api/workspace': () => workspace }); await settled();
    win.Router = { go: vi.fn((route) => win.setTimeout(() => win.FilePreview.switchDockContext('local', route.params.windowId, INSTANCE), 10)) };

    // WORKTREE notice from pane %15 (3rd pane) must route directly to %15, not %10
    await win.Blocks.openGitNotice({
      serverId: 'local',
      path: '/repo',
      commit: 'WORKTREE',
      paneId: '%15',
      target: { instanceId: INSTANCE, windowId: '@2', sessionId: '$1', paneId: '%15' },
    });
    expect(win.Router.go).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$1', windowId: '@2', paneId: '%15' },
    });

    // Falls back to top-level notice.paneId when target.paneId is omitted
    win.Router.go.mockClear();
    await win.Blocks.openGitNotice({
      serverId: 'local',
      path: '/repo',
      commit: COMMIT,
      paneId: '%11',
      target: { instanceId: INSTANCE, windowId: '@2' },
    });
    expect(win.Router.go).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$1', windowId: '@2', paneId: '%11' },
    });

    // When the source pane no longer exists (or is unknown), passes paneId: null rather than forcing panes[0]
    win.Router.go.mockClear();
    await win.Blocks.openGitNotice({
      serverId: 'local',
      path: '/repo',
      commit: 'WORKTREE',
      paneId: '%99',
      target: { instanceId: INSTANCE, windowId: '@2', paneId: '%99' },
    });
    expect(win.Router.go).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$1', windowId: '@2', paneId: null },
    });
  });

  it('refreshes workspace on open-git arrival when cached workspace lacks the newly created source pane', async () => {
    const freshWorkspace = {
      instanceId: INSTANCE,
      sessions: [{ id: '$1', name: 'dev', windows: [{ id: '@2', index: 2, name: 'Anymux', panes: [{ id: '%10' }, { id: '%25' }] }] }],
    };
    const { win } = setup({ '/api/workspace': () => freshWorkspace }); await settled();
    win.AppShell = {
      workspace: () => ({
        instanceId: INSTANCE,
        sessions: [{ id: '$1', name: 'dev', windows: [{ id: '@2', index: 2, name: 'Anymux', panes: [{ id: '%10' }] }] }],
      }),
    };
    const addPreview = vi.fn(); win.NotificationPanel = { addPreview };
    await win.PanelSlots.openers.get('open-git').run({
      serverId: 'local', path: '/repo', paneId: '%25', windowId: '@2', instanceId: INSTANCE, commit: 'WORKTREE', activate: false,
    });
    expect(addPreview).toHaveBeenCalledWith(expect.objectContaining({
      paneId: '%25',
      target: expect.objectContaining({ windowId: '@2', paneId: '%25' }),
    }), expect.any(Function));
  });
});

describe('large worktree file groups', () => {
  const file = (path, kind) => ({ path, staged: kind === 'staged', unstaged: kind !== 'staged',
    untracked: kind === 'untracked', index: kind === 'staged' ? 'M' : kind === 'untracked' ? '?' : ' ',
    worktree: kind === 'staged' ? ' ' : kind === 'untracked' ? '?' : 'M' });
  function worktree(files) {
    return setup({
      '/api/git/status': () => ({ root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false, head: { hash: 'h', subject: 's' }, files }),
      '/api/git/diff': () => ({ diff: '' }),
    });
  }

  it.each(['staged', 'modified', 'untracked'])('pages %s files while bulk actions include the hidden files', async (kind) => {
    const files = Array.from({ length: 950 }, (_, i) => file(`f${i}.txt`, kind));
    const context = worktree(files);
    await settled();
    const group = () => context.frame().querySelector('.git-list .git-group');
    const count = () => group().querySelectorAll('.git-file').length;
    expect(count()).toBe(300);
    context.press(kind === 'staged' ? '全部取消暂存' : '全部暂存', group());
    await settled();
    expect(context.send).toHaveBeenCalledWith('POST', kind === 'staged' ? '/api/git/unstage' : '/api/git/stage', {
      path: '/repo', files: files.map((f) => f.path),
    });
    expect(count()).toBe(300);
    context.press('显示更多 300 个文件', group());
    expect(count()).toBe(600);
    context.press('显示更多 300 个文件', group());
    expect(count()).toBe(900);
    context.press('显示更多 50 个文件', group());
    expect(count()).toBe(950);
    expect(group().querySelector('button.git-more')).toBeNull();
  });

  it('shows the selected batch after new files shift its position and keeps keyboard movement within drawn rows', async () => {
    const files = Array.from({ length: 950 }, (_, i) => file(`f${i}.txt`, 'modified'));
    const context = worktree(files);
    await settled();
    const list = context.frame().querySelector('.git-list');
    context.press('显示更多 300 个文件', list);
    context.press('显示更多 300 个文件', list);
    list.querySelector('[data-path="f800.txt"]').click();
    await settled();
    const scroll = vi.spyOn(context.win.HTMLElement.prototype, 'scrollIntoView');
    files.unshift(...Array.from({ length: 600 }, (_, i) => file(`new${i}.txt`, 'modified')));
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    expect(list.querySelectorAll('.git-file')).toHaveLength(300);
    const active = list.querySelector('.git-file.is-active');
    expect(active?.dataset.path).toBe('f800.txt');
    expect(scroll.mock.contexts).toContain(active);
    list.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(list.querySelector('.git-file.is-active').dataset.path).toBe('f801.txt');
    list.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(list.querySelector('.git-file.is-active').dataset.path).toBe('f800.txt');
    list.querySelector('[data-path="f899.txt"]').click();
    list.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(list.querySelector('.git-file.is-active').dataset.path).toBe('f899.txt');
    list.querySelector('[data-path="f600.txt"]').click();
    list.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(list.querySelector('.git-file.is-active').dataset.path).toBe('f600.txt');
    expect(list.querySelectorAll('.git-file')).toHaveLength(300);
    context.press('显示前面 300 个文件', list);
    expect(list.querySelectorAll('.git-file')).toHaveLength(600);
    expect(list.querySelector('.git-file').dataset.path).toBe('f300.txt');
    context.press('显示更多 50 个文件', list);
    expect(list.querySelectorAll('.git-file')).toHaveLength(650);
  });
});

describe('Git history presentation', () => {
  const commit = (hash, parents, refs = []) => ({ graph: '* ', commit: { hash, short: hash, parents, refs, subject: 'Commit ' + hash, author: 'T', date: 'now' } });

  it('draws the parent graph without routing rows, including octopus merges and shared ancestry', async () => {
    const context = setup({ '/api/git/log': () => ({ rows: [
      commit('merge', ['one', 'two', 'three']), { graph: '|\\', commit: null },
      commit('one', ['root']), commit('two', ['root']), commit('three', ['root']), commit('root', []),
    ] }) });
    await settled();
    context.press('历史');
    await settled();
    const rows = [...context.frame().querySelectorAll('.git-log-row')];
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.querySelector('svg').getAttribute('viewBox'))).toEqual(Array(5).fill('0 0 46 100'));
    expect(context.frame().querySelectorAll('.git-graph-dot.is-merge')).toHaveLength(1);
    const links = new Set([...context.frame().querySelectorAll('.git-graph-edge')].flatMap((e) =>
      e.dataset.from.split(' ').map((from) => from + '>' + e.dataset.to)));
    expect([...links].sort()).toEqual(['merge>one', 'merge>three', 'merge>two', 'one>root', 'three>root', 'two>root']);
    // Every child can still be followed along the shared rail into the root.
    expect(rows[4].querySelector('[data-to="root"]').dataset.from.split(' ').sort()).toEqual(['one', 'three', 'two']);
    expect(rows[4].querySelectorAll('path')).toHaveLength(1);
    rows[2].dispatchEvent(new context.win.MouseEvent('mouseenter'));
    expect(rows[4].querySelector('[data-to="root"]').classList.contains('is-traced')).toBe(true);
    // Track endpoints line up across row boundaries, even after another branch ends.
    for (let i = 0; i < rows.length - 1; i++) {
      const bottoms = [...rows[i].querySelectorAll('path')].map((p) => p.getAttribute('d')).filter((d) => d.endsWith('100'))
        .map((d) => d.includes('C') ? Number(d.split(' ').at(-2)) : Number(/^M(\d+)/.exec(d)[1]));
      const tops = [...rows[i + 1].querySelectorAll('path')].filter((p) => /^M\d+ 0/.test(p.getAttribute('d')))
        .map((p) => Number(/^M(\d+)/.exec(p.getAttribute('d'))[1]));
      expect([...new Set(bottoms)].sort()).toEqual([...new Set(tops)].sort());
    }
  });

  it('marks unloaded ancestry at the boundary', async () => {
    const context = setup({ '/api/git/log': () => ({ rows: [commit('tip', ['not-loaded'])] }) });
    await settled(); context.press('历史'); await settled();
    expect(context.frame().querySelector('.git-graph-edge.is-boundary').dataset.to).toBe('not-loaded');
    expect(context.frame().querySelectorAll('.git-graph-dot')).toHaveLength(1);
  });

  it('reserves graph space for visible tracks instead of distant merges or retired lanes', async () => {
    const branches = Array.from({ length: 8 }, (_, i) => 'branch' + i);
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => commit('tip' + i, [i === 29 ? 'merge' : 'tip' + (i + 1)])),
      commit('merge', branches), ...branches.map((hash) => commit(hash, ['root'])), commit('root', ['tail0']),
      ...Array.from({ length: 20 }, (_, i) => commit('tail' + i, i === 19 ? [] : ['tail' + (i + 1)])),
    ];
    const context = setup({ '/api/git/log': () => ({ rows }) });
    context.win.requestAnimationFrame = (fn) => context.win.setTimeout(fn, 0);
    context.win.cancelAnimationFrame = (id) => context.win.clearTimeout(id);
    await settled(); context.press('历史'); await settled();
    const log = context.frame().querySelector('.git-log');
    Object.defineProperty(log, 'clientHeight', { value: 460 });
    [...log.querySelectorAll('.git-log-row')].forEach((row, i) => {
      Object.defineProperty(row, 'offsetTop', { value: 4 + i * 46 });
      Object.defineProperty(row, 'offsetHeight', { value: 46 });
    });
    const scrollTo = async (top) => {
      log.scrollTop = top;
      log.dispatchEvent(new context.win.Event('scroll'));
      await settled();
    };
    const svg = log.querySelector('svg');
    const originalTracks = svg.outerHTML;
    await scrollTo(0);
    expect(log.style.getPropertyValue('--git-graph-width')).toBe('18px');
    await scrollTo(4 + 30 * 46);
    expect(log.style.getPropertyValue('--git-graph-width')).toBe('116px');
    await scrollTo(4 + 39 * 46);
    expect(log.style.getPropertyValue('--git-graph-width')).toBe('18px');
    // Fitting the gutter never scales, clips, or rewrites the actual track geometry.
    expect(svg.outerHTML).toBe(originalTracks);
    await scrollTo(0);
    expect(log.style.getPropertyValue('--git-graph-width')).toBe('18px');
  });

  it('retains the graph from older Nodes without guessing any missing parent links', async () => {
    const context = setup();
    await settled(); context.press('历史'); await settled();
    expect(context.frame().querySelector('.git-log').classList.contains('is-legacy-graph')).toBe(true);
    expect(context.frame().querySelector('.git-graph').textContent.trim()).toBe('●');
    expect(context.frame().querySelectorAll('.git-graph svg')).toHaveLength(0);
  });

  it('reserves the accent color for HEAD and its first-parent path', async () => {
    const context = setup({ '/api/git/log': () => ({ rows: [
      commit('feature', ['main']), commit('main', ['root'], ['HEAD -> main']), commit('root', []), commit('unrelated', []),
    ] }) });
    await settled(); context.press('历史'); await settled();
    const rows = context.frame().querySelectorAll('.git-log-row');
    expect(rows[0].querySelector('.git-graph-dot').classList.contains('git-g0')).toBe(false);
    expect(rows[1].querySelector('.git-graph-dot').classList.contains('git-g0')).toBe(true);
    expect(rows[2].querySelector('.git-graph-dot').classList.contains('git-g0')).toBe(true);
    expect(rows[3].querySelectorAll('.git-graph-edge')).toHaveLength(0);
  });

  it('keeps titles first, merges matching remote refs, folds extra refs, and lets keyboard users adjust the saved split', async () => {
    const context = setup({ '/api/git/log': () => ({ rows: [commit('tip', [], ['github/main', 'HEAD -> main', 'tag: v1'])] }) });
    await settled(); context.press('历史'); await settled();
    const frame = context.frame();
    const row = frame.querySelector('.git-log-row');
    expect(row.querySelector('.git-subject').textContent).toBe('Commit tip');
    const firstBadge = row.querySelector('.git-log-labels > .git-ref');
    expect(firstBadge.textContent).toBe('main');
    expect(firstBadge.classList.contains('is-synced')).toBe(true);
    expect(row.querySelector('.git-ref-more').textContent).toBe('+1');
    expect(row.querySelectorAll('.git-ref-menu .git-ref')).toHaveLength(2);
    const grip = frame.querySelector('.git-history-resizer');
    grip.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(grip.getAttribute('aria-valuenow')).toBe('40');
    expect(context.win.BlockHost._test.instances()[0].params.historyWidth).toBe(40);
    grip.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(grip.getAttribute('aria-valuenow')).toBe('38');
  });

  it('keeps git-ref-menu hidden by default without Popover API support and manages open/close lifecycle via hidden', async () => {
    expect(CSS).toContain('.git-ref-menu[hidden] { display: none; }');
    expect(CSS).not.toContain(':not(:popover-open)');

    const context = setup({ '/api/git/log': () => ({ rows: [
      commit('first', [], ['HEAD -> main', 'feat/other', 'tag: v1']),
      commit('second', ['first'], ['origin/feat/x', 'feat/y']),
    ] }) });
    await settled(); context.press('历史'); await settled();
    const frame = context.frame();
    const rows = frame.querySelectorAll('.git-log-row');
    const btn1 = rows[0].querySelector('.git-ref-more');
    const menu1 = rows[0].querySelector('.git-ref-menu');
    const btn2 = rows[1].querySelector('.git-ref-more');
    const menu2 = rows[1].querySelector('.git-ref-menu');

    expect(menu1.hidden).toBe(true);
    expect(menu2.hidden).toBe(true);
    expect(btn1.getAttribute('aria-expanded')).toBe('false');
    expect(menu1.hasAttribute('popover')).toBe(false);

    // Click to open first menu even without showPopover/togglePopover
    btn1.getBoundingClientRect = () => ({ left: 400, bottom: 120, top: 96, right: 430, width: 30, height: 24 });
    btn1.click();
    expect(menu1.hidden).toBe(false);
    expect(btn1.getAttribute('aria-expanded')).toBe('true');
    expect(menu1.style.left).toBe('400px');
    expect(menu1.style.top).toBe('124px');

    // Click same button toggles it closed
    btn1.click();
    expect(menu1.hidden).toBe(true);
    expect(btn1.getAttribute('aria-expanded')).toBe('false');

    // Reopen first, then opening second closes first
    btn1.click();
    expect(menu1.hidden).toBe(false);
    btn2.getBoundingClientRect = () => ({ left: 300, bottom: 200, top: 176, right: 330, width: 30, height: 24 });
    btn2.click();
    expect(menu1.hidden).toBe(true);
    expect(btn1.getAttribute('aria-expanded')).toBe('false');
    expect(menu2.hidden).toBe(false);
    expect(btn2.getAttribute('aria-expanded')).toBe('true');

    // Outside mousedown closes open menu
    context.doc.body.dispatchEvent(new context.win.MouseEvent('mousedown', { bubbles: true }));
    expect(menu2.hidden).toBe(true);
    expect(btn2.getAttribute('aria-expanded')).toBe('false');

    // Escape closes open menu and returns focus to trigger
    btn1.click();
    expect(menu1.hidden).toBe(false);
    context.doc.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu1.hidden).toBe(true);
    expect(btn1.getAttribute('aria-expanded')).toBe('false');

    // Scrolling .git-log closes open menu
    context.win.requestAnimationFrame = () => 1;
    btn1.click();
    expect(menu1.hidden).toBe(false);
    frame.querySelector('.git-log').dispatchEvent(new context.win.Event('scroll'));
    expect(menu1.hidden).toBe(true);
    expect(btn1.getAttribute('aria-expanded')).toBe('false');

    // When showPopover/hidePopover exist on HTMLElement, uses popover="manual" alongside hidden
    const popCtx = setup({ '/api/git/log': () => ({ rows: [commit('tip', [], ['HEAD -> main', 'tag: v1'])] }) });
    const showPopover = vi.fn();
    const hidePopover = vi.fn();
    popCtx.win.HTMLElement.prototype.showPopover = showPopover;
    popCtx.win.HTMLElement.prototype.hidePopover = hidePopover;
    await settled(); popCtx.press('历史'); await settled();
    const popRow = popCtx.frame().querySelector('.git-log-row');
    const popBtn = popRow.querySelector('.git-ref-more');
    const popMenu = popRow.querySelector('.git-ref-menu');
    expect(popMenu.getAttribute('popover')).toBe('manual');
    expect(popMenu.hidden).toBe(true);
    popBtn.click();
    expect(popMenu.hidden).toBe(false);
    expect(showPopover).toHaveBeenCalledTimes(1);
    popBtn.click();
    expect(popMenu.hidden).toBe(true);
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('folds long messages and changes wrapping without recreating the diff', async () => {
    const body = 'A long explanation.\n'.repeat(10) + '\nCo-Authored-By: Contributor <c@example.test>';
    const context = setup({ '/api/git/show': () => ({ diff: COMMIT + '\nT\nnow\n\nSubject\n\n' + body + '\n\n' + NOTES_DIFF,
      files: [{ path: 'notes.md', status: 'M', added: 1, removed: 1 }] }) });
    await settled(); context.press('历史'); await settled();
    context.frame().querySelector('.git-log-row').click(); await settled();
    const frame = context.frame();
    const message = frame.querySelector('.git-commit-message');
    expect(message.open).toBe(false);
    expect(message.querySelector('pre').textContent).toBe(body);
    const code = frame.querySelector('.git-commit-diffs .blk-code');
    expect(frame.querySelector('.git-block').classList.contains('is-wrap-diff')).toBe(true);
    frame.querySelector('.git-commit-files .git-wrap-toggle').click();
    expect(frame.querySelector('.git-block').classList.contains('is-wrap-diff')).toBe(false);
    expect(context.win.BlockHost._test.instances()[0].params.wrapDiff).toBe(false);
    expect(frame.querySelector('.git-commit-diffs .blk-code')).toBe(code);
  });
});

describe('a commit in the Git history', () => {
  async function openCommit(context) {
    await settled();
    context.press('历史');
    await settled();
    context.frame().querySelector('.git-log-row.has-commit').click();
    await settled();
    return [...context.frame().querySelectorAll('.git-commit-file-list .git-file')];
  }
  // The changes view keeps its own buttons with the same names, out of sight.
  const detail = (context) => context.frame().querySelector('.git-log-detail');

  it('lists the files it changed, with what kind of change and how many lines', async () => {
    const context = setup();
    const rows = await openCommit(context);
    expect(rows.map((row) => row.querySelector('.git-badge').textContent)).toEqual(['M', 'A', 'D']);
    expect(rows.map((row) => row.querySelector('.git-file-base').textContent)).toEqual(['notes.md', 'logo.png', 'old.txt']);
    expect(rows.map((row) => row.querySelector('.git-file-stats').textContent)).toEqual(['+1−1', '二进制', '+0−1']);
    expect(context.frame().querySelector('.git-commit-files .git-group-head').textContent).toContain('改动的文件3');
    // Every file's diff is there to begin with, the binary one with nothing in it.
    expect(context.frame().querySelectorAll('.git-commit-diffs .blk-diff-filebox')).toHaveLength(3);
  });

  it('shows one file\'s diff on its own, and all of them again', async () => {
    const context = setup();
    const rows = await openCommit(context);
    rows[2].click();
    const diffs = context.frame().querySelector('.git-commit-diffs');
    expect(rows[2].classList.contains('is-active')).toBe(true);
    expect(diffs.querySelector('.git-commit-file-diff').textContent).toContain('bye');
    expect(diffs.textContent).not.toContain('# Two');

    context.press('全部文件', detail(context));
    expect(rows[2].classList.contains('is-active')).toBe(false);
    expect(diffs.textContent).toContain('# Two');
    expect(diffs.textContent).toContain('bye');
  });

  it('previews a file as the commit left it and as it was before, through the file preview', async () => {
    const context = setup();
    const rows = await openCommit(context);
    rows[0].click();
    context.press('预览', detail(context));
    await settled();

    expect(context.fileQueries().at(-1)).toEqual({ rev: COMMIT, file: 'notes.md', path: '/repo' });
    const [box, source] = context.renderInto.mock.calls.at(-1);
    expect(box.classList.contains('git-preview')).toBe(true);
    expect(source).toMatchObject({
      name: '/repo/notes.md', content: 'text of ' + COMMIT, versioned: true,
      rawUrl: '/n/x/api/git/raw?rev=' + COMMIT + '&file=notes.md&path=%2Frepo&token=t',
    });

    context.press('改动前', detail(context));
    await settled();
    expect(context.fileQueries().at(-1)).toEqual({ rev: COMMIT + '^', file: 'notes.md', path: '/repo' });
    expect(context.renderInto.mock.calls.at(-1)[1].content).toBe('text of ' + COMMIT + '^');
  });

  it('opens a binary file as itself, and only the versions it has can be picked', async () => {
    const context = setup();
    const rows = await openCommit(context);
    rows[1].click();
    await settled();
    expect(context.fileQueries().at(-1)).toMatchObject({ rev: COMMIT, file: 'logo.png' });
    expect(context.buttonFor('改动前', detail(context)).disabled).toBe(true);
    expect(context.buttonFor('改动后', detail(context)).classList.contains('is-active')).toBe(true);

    // Asked for, its diff is there, and says why it is empty.
    context.press('差异', detail(context));
    expect(context.frame().querySelector('.git-commit-file-diff').textContent).toContain('二进制文件');

    rows[2].click();
    context.press('预览', detail(context));
    await settled();
    expect(context.buttonFor('改动后', detail(context)).disabled).toBe(true);
    expect(context.fileQueries().at(-1)).toMatchObject({ rev: COMMIT + '^', file: 'old.txt' });
  });
});

describe('a changed file in the Git block', () => {
  const select = async (context, path, staged) => {
    context.frame().querySelector(`.git-file[data-path="${path}"][data-staged="${staged ? 1 : 0}"]`).click();
    await settled();
  };

  it('previews the file on disk, and the index as it was before', async () => {
    const context = setup();
    await settled();
    await select(context, 'notes.md', false);
    context.press('预览');
    await settled();
    expect(context.renderInto.mock.calls.at(-1)[1]).toEqual({ path: '/repo/notes.md', machine: '/n/x' });

    context.press('改动前');
    await settled();
    expect(context.fileQueries().at(-1)).toEqual({ rev: 'INDEX', file: 'notes.md', path: '/repo' });
  });

  it('previews a staged file from the index, with nothing before a file that is new', async () => {
    const context = setup();
    await settled();
    await select(context, 'logo.png', true);
    // Binary: straight to the file itself.
    expect(context.fileQueries().at(-1)).toMatchObject({ rev: 'INDEX', file: 'logo.png' });
    expect(context.buttonFor('改动前').disabled).toBe(true);
  });

  it('keeps showing files as themselves on the next file, starting at its new version', async () => {
    const context = setup();
    await settled();
    await select(context, 'notes.md', false);
    context.press('预览');
    await settled();
    context.press('改动前');
    await settled();

    await select(context, 'new.txt', false);
    expect(context.buttonFor('预览').classList.contains('is-active')).toBe(true);
    expect(context.buttonFor('改动前').disabled).toBe(true);
    expect(context.renderInto.mock.calls.at(-1)[1]).toEqual({ path: '/repo/new.txt', machine: '/n/x' });
  });

  it('does not draw the preview again on a background refresh that changed nothing', async () => {
    const context = setup();
    await settled();
    await select(context, 'notes.md', false);
    context.press('预览');
    await settled();
    const drawn = context.renderInto.mock.calls.length;

    context.status.branch = 'renamed';
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    expect(context.get.mock.calls.filter(([path]) => path === '/api/git/status').length).toBeGreaterThan(1);
    expect(context.renderInto.mock.calls.length).toBe(drawn);
  });
});

describe('a large commit in the Git history', () => {
  const HEADER = COMMIT + '\nT <t@e>\nnow\n\nbig one\n';
  const text = (name, n = 2) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1,${n} +1,${n} @@\n`
    + Array.from({ length: n }, (_, i) => `-old ${i}\n+new ${name} ${i}\n`).join('');
  const file = (path, added, removed, extra = {}) => ({ path, from: null, status: 'M', added, removed, binary: false, ...extra });

  /** /show-file answers held until let go, counting how many wait at once. */
  function heldFiles() {
    const held = [];
    let waiting = 0;
    let most = 0;
    const answer = (query) => new Promise((resolve) => {
      waiting += 1;
      most = Math.max(most, waiting);
      held.push({ file: query.file, query, go: () => { waiting -= 1; resolve({ diff: text(query.file) }); } });
    });
    return { held, answer, most: () => most, releaseAll: async () => { while (held.some((h) => !h.done)) { held.filter((h) => !h.done).forEach((h) => { h.done = true; h.go(); }); await settled(); } } };
  }

  async function openCommit(context) {
    await settled();
    context.press('历史');
    await settled();
    context.frame().querySelector('.git-log-row.has-commit').click();
    await settled();
  }
  const detail = (context) => context.frame().querySelector('.git-log-detail');
  const sections = (context) => [...detail(context).querySelectorAll('.git-lazy-file')];
  const sectionFor = (context, path) => sections(context).find((s) => s.querySelector('.blk-diff-filename').textContent === path);

  it('lists its files at once and loads each file\'s diff on its own, a few at a time', async () => {
    const files = heldFiles();
    const small = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'];
    const context = setup({
      '/api/git/show': () => ({
        diff: HEADER, diffOmitted: true,
        files: [...small.map((p) => file(p, 2, 2)), file('huge.js', 3000, 0), file('logo.png', 0, 0, { binary: true })],
      }),
      '/api/git/show-file': files.answer,
    });
    await openCommit(context);

    expect(detail(context).querySelector('.git-commit-card h3').textContent).toBe('big one');
    expect(sections(context)).toHaveLength(7);
    expect(files.held.map((h) => h.file)).toEqual(['a.js', 'b.js', 'c.js']);
    await files.releaseAll();
    expect(files.most()).toBe(3);
    expect(files.held.map((h) => h.file).sort()).toEqual(small);
    expect(files.held[0].query).toMatchObject({ commit: COMMIT, path: '/repo' });
    expect(sectionFor(context, 'a.js').querySelectorAll('.blk-line')).toHaveLength(4);

    // Not loaded unless asked: a file with a great many changed lines, and a binary one.
    expect(sectionFor(context, 'logo.png').textContent).toContain('二进制文件');
    const ask = sectionFor(context, 'huge.js').querySelector('button.git-lazy-note');
    expect(ask.textContent).toBe('改动较多（+3000 −0），点击加载');
    ask.click();
    await settled();
    expect(files.held.at(-1).file).toBe('huge.js');
  });

  it('reuses a diff it already has when a file is picked on its own, and asks only once otherwise', async () => {
    const files = heldFiles();
    const context = setup({
      '/api/git/show': () => ({ diff: HEADER, diffOmitted: true, files: [file('a.js', 2, 2), file('huge.js', 3000, 0)] }),
      '/api/git/show-file': files.answer,
    });
    await openCommit(context);
    await files.releaseAll();
    const asked = () => files.held.map((h) => h.file);
    expect(asked()).toEqual(['a.js']);

    const rows = [...detail(context).querySelectorAll('.git-commit-file-list .git-file')];
    rows[0].click();
    await settled();
    expect(asked()).toEqual(['a.js']);
    expect(detail(context).querySelector('.git-commit-file-diff').textContent).toContain('new a.js 0');

    rows[1].click();
    await files.releaseAll();
    context.press('全部文件', detail(context));
    rows[1].click();
    await settled();
    expect(asked()).toEqual(['a.js', 'huge.js']);
  });

  it.each(['file', 'commit', 'dispose'])('stops the old lazy queue after switching to %s', async (next) => {
    const files = heldFiles();
    const many = Array.from({ length: 8 }, (_, i) => file(`f${i}.txt`, 1, 1));
    const context = setup({
      '/api/git/log': () => ({ rows: [COMMIT, 'ab1cdef0'].map((hash) => ({ graph: '* ', commit: { hash, short: hash, refs: [], subject: hash, author: 'T', date: 'now' } })) }),
      '/api/git/show': (query) => ({ diff: HEADER, diffOmitted: true, files: query.commit === COMMIT ? many : [] }),
      '/api/git/show-file': files.answer,
    });
    await openCommit(context);
    expect(files.held.map((h) => h.file)).toEqual(['f0.txt', 'f1.txt', 'f2.txt']);
    if (next === 'file') detail(context).querySelector('.git-commit-file-list .git-file').click();
    else if (next === 'commit') context.frame().querySelectorAll('.git-log-row.has-commit')[1].click();
    else context.win.BlockHost._test.instances()[0].impl.dispose();
    await files.releaseAll();
    expect(files.held.map((h) => h.file)).toEqual(['f0.txt', 'f1.txt', 'f2.txt']);
  });

  it.each(['all', 'single'])('finishes the %s file diff while its window is temporarily detached', async (mode) => {
    const files = heldFiles();
    const context = setup({
      '/api/git/show': () => ({ diff: HEADER, diffOmitted: true, files: [file('a.js', 2, 2)] }),
      '/api/git/show-file': files.answer,
    });
    await openCommit(context);
    if (mode === 'single') detail(context).querySelector('.git-commit-file-list .git-file').click();
    const frame = context.frame();
    const parent = frame.parentNode;
    frame.remove();
    await files.releaseAll();
    parent.appendChild(frame);
    context.win.BlockHost._test.instances()[0].impl.onShow();
    await settled();
    expect(detail(context).textContent).toContain('new a.js 0');
  });

  it.each(['all', 'single'])('shows a %s file error that arrived while its window was detached', async (mode) => {
    let fail;
    const context = setup({
      '/api/git/show': () => ({ diff: HEADER, diffOmitted: true, files: [file('a.js', 2, 2)] }),
      '/api/git/show-file': () => new Promise((_resolve, reject) => { fail = reject; }),
    });
    await openCommit(context);
    if (mode === 'single') detail(context).querySelector('.git-commit-file-list .git-file').click();
    const frame = context.frame();
    const parent = frame.parentNode;
    frame.remove();
    fail(new Error('could not read a.js'));
    await settled();
    parent.appendChild(frame);
    expect(detail(context).textContent).toContain('could not read a.js');
    expect(detail(context).textContent).not.toContain('读取差异');
  });

  it('shows the commit picked last, whatever order the answers come in', async () => {
    const answers = {};
    const context = setup({
      '/api/git/log': () => ({ rows: ['first', 'second'].map((subject, i) => ({ graph: '* ', commit: { hash: 'ab' + i + 'cdef0', short: 'ab' + i, refs: [], subject, author: 'T', date: 'now' } })) }),
      '/api/git/show': (query) => new Promise((resolve) => { answers[query.commit] = resolve; }),
    });
    await settled();
    context.press('历史');
    await settled();
    const commits = [...context.frame().querySelectorAll('.git-log-row.has-commit')];
    commits[0].click();
    commits[1].click();
    answers.ab1cdef0({ diff: 'ab1cdef0\nT <t@e>\nnow\n\nsecond\n', files: [] });
    await settled();
    answers.ab0cdef0({ diff: 'ab0cdef0\nT <t@e>\nnow\n\nfirst\n', files: [] });
    await settled();
    expect(detail(context).querySelector('.git-commit-card h3').textContent).toBe('second');
  });

  it('keeps the latest commit when an older request fails later', async () => {
    const answers = {};
    const context = setup({
      '/api/git/log': () => ({ rows: ['first', 'second'].map((subject, i) => ({ graph: '* ', commit: { hash: 'ab' + i + 'cdef0', short: 'ab' + i, refs: [], subject, author: 'T', date: 'now' } })) }),
      '/api/git/show': (query) => new Promise((resolve, reject) => { answers[query.commit] = { resolve, reject }; }),
    });
    await settled(); context.press('历史'); await settled();
    const commits = context.frame().querySelectorAll('.git-log-row.has-commit');
    commits[0].click();
    commits[1].click();
    answers.ab1cdef0.resolve({ diff: 'ab1cdef0\nT <t@e>\nnow\n\nsecond\n', files: [] });
    await settled();
    answers.ab0cdef0.reject(new Error('the old request failed'));
    await settled();
    expect(detail(context).textContent).toContain('second');
    expect(detail(context).textContent).not.toContain('the old request failed');
  });

  it('lists the first 300 files, and the rest when asked', async () => {
    const many = Array.from({ length: 350 }, (_, i) => file(`f${i}.txt`, 1, 0));
    const context = setup({ '/api/git/show': () => ({ diff: HEADER, diffOmitted: true, files: many }) });
    await openCommit(context);
    const rows = () => detail(context).querySelectorAll('.git-commit-file-list .git-file').length;
    expect(rows()).toBe(300);
    context.press('显示更多 50 个文件', detail(context));
    expect(rows()).toBe(350);
  });

  it.each(['list', 'diffs'])('adds at most 300 more files per click in the %s', async (mode) => {
    const many = Array.from({ length: 950 }, (_, i) => file(`f${i}.png`, 0, 0, { binary: true }));
    const context = setup({ '/api/git/show': () => ({ diff: HEADER, diffOmitted: true, files: many }) });
    await openCommit(context);
    const scope = detail(context).querySelector(mode === 'list' ? '.git-commit-files' : '.git-commit-diffs');
    const count = () => scope.querySelectorAll(mode === 'list' ? '.git-commit-file-list .git-file' : '.git-lazy-file').length;
    expect(count()).toBe(300);
    scope.querySelector('button.git-more').click();
    expect(count()).toBe(600);
    scope.querySelector('button.git-more').click();
    expect(count()).toBe(900);
    context.press('显示更多 50 个文件', scope);
    expect(count()).toBe(950);
    expect(scope.querySelector('button.git-more')).toBeNull();
  });
});

describe('pending Git version previews', () => {
  it.each(['file', 'dispose'])('invalidates a pending version preview on %s', async (next) => {
    let answer;
    const context = setup({ '/api/git/file': () => new Promise((resolve) => { answer = resolve; }) });
    await settled();
    const preview = context.frame().querySelector('.git-preview');
    const dispose = vi.spyOn(context.win.FilePreview, 'disposeRendered');
    if (next === 'file') context.frame().querySelector('.git-list [data-path="notes.md"]').click();
    else context.win.BlockHost._test.instances()[0].impl.dispose();
    await settled();
    answer({ isImage: true, size: 3, tooLarge: false });
    await settled();
    expect(context.renderInto).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith(preview);
  });

  it('retains a pending version preview while its window is temporarily detached', async () => {
    let answer;
    const context = setup({ '/api/git/file': () => new Promise((resolve) => { answer = resolve; }) });
    await settled();
    const frame = context.frame();
    const preview = frame.querySelector('.git-preview');
    const parent = frame.parentNode;
    frame.remove();
    answer({ isImage: true, size: 3, tooLarge: false });
    await settled();
    parent.appendChild(frame);
    expect(preview.textContent).toContain('rendered /repo/logo.png');
  });

  it('invalidates the pending version preview when another commit is opened', async () => {
    let answer;
    const context = setup({
      '/api/git/log': () => ({ rows: [COMMIT, 'ab1cdef0'].map((hash) => ({ graph: '* ', commit: { hash, short: hash, refs: [], subject: hash, author: 'T', date: 'now' } })) }),
      '/api/git/file': (query) => query.rev === 'INDEX' ? { isImage: true, size: 3, tooLarge: false }
        : new Promise((resolve) => { answer = resolve; }),
    });
    await settled(); context.press('历史'); await settled();
    const commits = context.frame().querySelectorAll('.git-log-row.has-commit');
    commits[0].click(); await settled();
    const detail = context.frame().querySelector('.git-log-detail');
    detail.querySelector('.git-commit-file-list .git-file').click();
    context.press('预览', detail); await settled();
    const preview = detail.querySelector('.git-preview');
    context.renderInto.mockClear();
    commits[1].click(); await settled();
    answer({ isText: true, content: '# previous version', size: 18, tooLarge: false });
    await settled();
    expect(context.renderInto).not.toHaveBeenCalled();
    expect(preview.textContent).not.toContain('rendered');
  });
});

describe('a Git refresh that fails', () => {
  const failure = () => Object.assign(new Error('Network request failed'), { code: 'NETWORK_ERROR' });
  const note = (context) => context.frame().querySelector('.git-refresh-failed');
  const refresh = (context) => context.frame().querySelector('[aria-label="刷新"]').click();
  const backgroundRefresh = (context) => context.win.dispatchEvent(new context.win.Event('focus'));
  const select = async (context, path, staged) => {
    context.frame().querySelector(`.git-file[data-path="${path}"][data-staged="${staged ? 1 : 0}"]`).click();
    await settled();
  };

  it('leaves the changes and the diff on screen, says so, and clears that once one works', async () => {
    const context = setup();
    await settled();
    await select(context, 'notes.md', false);
    const diffLines = () => context.frame().querySelectorAll('.git-diff-scroll .blk-line').length;
    expect(diffLines()).toBeGreaterThan(0);
    expect(note(context).hidden).toBe(true);

    context.fail['/api/git/status'] = failure();
    backgroundRefresh(context);
    await settled();
    expect(context.frame().querySelectorAll('.git-file')).toHaveLength(3);
    expect(diffLines()).toBeGreaterThan(0);
    expect(context.frame().querySelector('.git-state').hidden).toBe(true);
    expect(note(context).hidden).toBe(false);
    expect(note(context).title).toContain('Network request failed');

    delete context.fail['/api/git/status'];
    backgroundRefresh(context);
    await settled();
    expect(note(context).hidden).toBe(true);
  });

  it('leaves the diff on screen when only its refresh fails', async () => {
    const context = setup();
    await settled();
    await select(context, 'notes.md', false);
    context.fail['/api/git/diff'] = failure();
    context.status.branch = 'changed';
    backgroundRefresh(context);
    await settled();
    expect(context.frame().querySelector('.git-diff-scroll').textContent).toContain('# Two');
    expect(note(context).hidden).toBe(false);
  });

  it('still says what went wrong when there was nothing to keep', async () => {
    const context = setup({ '/api/git/status': () => Promise.reject(failure()) });
    await settled();
    const state = context.frame().querySelector('.git-state');
    expect(state.hidden).toBe(false);
    expect(state.textContent).toContain('Network request failed');
    expect(note(context).hidden).toBe(true);
  });

  it('keeps the history and the commit open in it, through a refresh that changed nothing and one that failed', async () => {
    const context = setup();
    await settled();
    context.press('历史');
    await settled();
    context.frame().querySelector('.git-log-row.has-commit').click();
    await settled();
    const card = () => context.frame().querySelector('.git-log-detail .git-commit-card');
    const log = context.frame().querySelector('.git-log');
    expect(card()).not.toBeNull();

    refresh(context);
    await settled();
    expect(context.frame().querySelector('.git-log')).toBe(log);
    expect(card()).not.toBeNull();

    context.fail['/api/git/log'] = failure();
    refresh(context);
    await settled();
    expect(context.frame().querySelector('.git-log')).toBe(log);
    expect(card()).not.toBeNull();
    expect(note(context).hidden).toBe(false);
  });

  it('keeps the commit open when the history it is in has changed, as a relative date does', async () => {
    let date = 'now';
    const context = setup({
      '/api/git/log': () => ({ rows: [{ graph: '* ', commit: { hash: COMMIT, short: 'c1c1c1c', refs: [], subject: 'second', author: 'T', date } }] }),
    });
    await settled();
    context.press('历史');
    await settled();
    context.frame().querySelector('.git-log-row.has-commit').click();
    await settled();
    const shows = () => context.get.mock.calls.filter(([path]) => path === '/api/git/show').length;
    const detail = context.frame().querySelector('.git-log-detail');
    expect(shows()).toBe(1);

    date = 'a minute ago';
    context.frame().querySelector('[aria-label="刷新"]').click();
    await settled();
    // The list is new; the open commit is the same, not read again.
    expect(context.frame().querySelector('.git-log-row').textContent).toContain('a minute ago');
    expect(context.frame().querySelector('.git-log-detail')).toBe(detail);
    expect(detail.querySelector('.git-commit-card h3').textContent).toBe('second');
    expect(context.frame().querySelector('.git-log-row.is-active')).not.toBeNull();
    expect(shows()).toBe(1);
  });
});

describe('Git reads asked for more than once', () => {
  /** /api/git/status answers held until let go. */
  function heldStatus(context) {
    const held = [];
    return {
      held,
      answer: () => new Promise((resolve) => { held.push(() => resolve(JSON.parse(JSON.stringify(context.status)))); }),
      release: async () => { while (held.length) held.shift()(); await settled(); },
    };
  }
  const statusReads = (context) => context.get.mock.calls.filter(([path]) => path === '/api/git/status').length;

  it('asks once while a refresh is under way, however many ask', async () => {
    const answers = {};
    const context = setup(answers);
    // The first read answers at once; from here on, they are held.
    await settled();
    const status = heldStatus(context);
    answers['/api/git/status'] = () => status.answer();
    const before = statusReads(context);
    context.frame().querySelector('[aria-label="刷新"]').click();
    context.frame().querySelector('[aria-label="刷新"]').click();
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    expect(statusReads(context) - before).toBe(1);
    await status.release();
  });

  it('asks again after a write, rather than take an answer from before it', async () => {
    const answers = {};
    const context = setup(answers);
    await settled();
    const status = heldStatus(context);
    answers['/api/git/status'] = () => status.answer();
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    const before = statusReads(context);
    expect(status.held).toHaveLength(1);

    // Staging finishes while that read is still out.
    context.frame().querySelector('.git-file[data-path="notes.md"] [aria-label="暂存"]').click();
    await settled();
    expect(statusReads(context)).toBe(before);
    await status.release();
    expect(statusReads(context)).toBe(before + 1);
    await status.release();
  });

  it('shows the diff of the file picked last, whatever order the answers come in', async () => {
    const answers = {};
    const context = setup({
      '/api/git/diff': (query) => new Promise((resolve) => { answers[query.file] = resolve; }),
    });
    await settled();
    context.frame().querySelector('.git-file[data-path="notes.md"]').click();
    context.frame().querySelector('.git-file[data-path="new.txt"]').click();
    answers['new.txt']({ diff: NEW_DIFF });
    await settled();
    answers['notes.md']({ diff: NOTES_DIFF });
    await settled();
    const shown = context.frame().querySelector('.git-diff-title strong').textContent;
    expect(shown).toBe('new.txt');
  });
});

describe('Git history anchoring and persisted commits', () => {
  const row = (hash, subject, refs = []) => ({
    graph: '* ',
    commit: { hash, short: hash.slice(0, 7), refs, subject, author: 'T', date: 'now' },
  });

  it('does not truncate newer commits when opening or restoring a saved commit present in full history', async () => {
    const HEAD = 'aaaaaaaaaaaaaaaa';
    const OLD = '9d6f52cc9b91d79b';
    let rows = [row(HEAD, 'latest commit', ['HEAD -> develop_farmer']), row(OLD, 'older commit')];
    const context = setup({
      '/api/git/log': (query) => ({ rows: query.commit ? rows.filter((r) => r.commit.hash === query.commit) : rows }),
    });
    await settled();
    context.win.BlockHost.openInWindow('git', { path: '/repo', commit: OLD }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();

    const logCalls = () => context.get.mock.calls.filter(([path]) => path === '/api/git/log');
    expect(logCalls().every(([, query]) => !query.commit)).toBe(true);
    const subjects = () => [...context.frame().querySelectorAll('.git-log-row .git-subject')].map((n) => n.textContent);
    expect(subjects()).toEqual(['latest commit', 'older commit']);
    expect(context.frame().querySelector('.git-log-row.is-active .git-subject').textContent).toBe('older commit');
    expect(context.frame().querySelector('.git-log-anchor')).toBeNull();
    expect(context.get).toHaveBeenCalledWith('/api/git/show', expect.objectContaining({ commit: OLD }));

    const NEWEST = 'bbbbbbbbbbbbbbbb';
    rows = [row(NEWEST, 'newest commit', ['HEAD -> develop_farmer']), row(HEAD, 'latest commit'), row(OLD, 'older commit')];
    context.frame().querySelector('[aria-label="刷新"]').click();
    await settled();
    expect(subjects()).toEqual(['newest commit', 'latest commit', 'older commit']);
    expect(context.frame().querySelector('.git-log-row.is-active .git-subject').textContent).toBe('older commit');
  });

  it('falls back to an anchored log when the requested commit is outside the normal list, and returns to latest', async () => {
    const HEAD = 'aaaaaaaaaaaaaaaa';
    const VERY_OLD = '1234567890abcdef';
    const context = setup({
      '/api/git/log': (query) => ({
        rows: query.commit === VERY_OLD
          ? [row(VERY_OLD, 'ancient commit')]
          : [row(HEAD, 'latest commit', ['HEAD -> main'])],
      }),
    });
    await settled();
    context.win.BlockHost.openInWindow('git', { path: '/repo', commit: VERY_OLD }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();

    const logCalls = () => context.get.mock.calls.filter(([path]) => path === '/api/git/log');
    expect(logCalls()).toHaveLength(2);
    expect(logCalls()[0][1]).not.toHaveProperty('commit');
    expect(logCalls()[1][1]).toMatchObject({ commit: VERY_OLD });
    expect(context.frame().querySelector('.git-log-anchor').textContent).toContain('1234567');
    expect(context.frame().querySelector('.git-log-row.is-active .git-subject').textContent).toBe('ancient commit');

    context.press('查看最新', context.frame().querySelector('.git-log-anchor'));
    await settled();
    expect(logCalls().at(-1)[1]).not.toHaveProperty('commit');
    expect(context.frame().querySelector('.git-log-anchor')).toBeNull();
    expect(context.frame().querySelector('.git-log-row .git-subject').textContent).toBe('latest commit');
    expect(context.win.BlockHost._test.instances()[0].params.commit).toBeNull();

    // Also verify topbar refresh clears an active anchor.
    context.win.BlockHost.openInWindow('git', { path: '/repo', commit: VERY_OLD }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();
    expect(context.frame().querySelector('.git-log-anchor')).not.toBeNull();
    context.frame().querySelector('[aria-label="刷新"]').click();
    await settled();
    expect(logCalls().at(-1)[1]).not.toHaveProperty('commit');
    expect(context.frame().querySelector('.git-log-anchor')).toBeNull();
  });

  it('falls back gracefully to full history and clears params.commit when the saved commit no longer exists', async () => {
    const HEAD = 'aaaaaaaaaaaaaaaa';
    const GONE = 'deadbeefcafebabe';
    const context = setup({
      '/api/git/log': (query) => {
        if (query.commit === GONE) return Promise.reject(new Error('invalid_commit'));
        return { rows: [row(HEAD, 'latest commit', ['HEAD -> main'])] };
      },
    });
    await settled();
    context.win.BlockHost.openInWindow('git', { path: '/repo', commit: GONE }, { serverId: 'local', instanceId: INSTANCE, windowId: '@0' });
    await settled();

    expect(context.frame().querySelector('.git-log-anchor')).toBeNull();
    expect(context.frame().querySelector('.git-log-row .git-subject').textContent).toBe('latest commit');
    expect(context.win.BlockHost._test.instances()[0].params.commit).toBeNull();
  });

  it('clears persisted params.commit when switching back to changes', async () => {
    const HEAD = 'aaaaaaaaaaaaaaaa';
    const context = setup({
      '/api/git/log': () => ({ rows: [row(HEAD, 'latest commit', ['HEAD -> main'])] }),
    });
    await settled();
    context.press('历史');
    await settled();
    context.frame().querySelector('.git-log-row.has-commit').click();
    await settled();
    expect(context.win.BlockHost._test.instances()[0].params.commit).toBe(HEAD);

    context.frame().querySelector('[aria-label="更改"]').click();
    await settled();
    expect(context.win.BlockHost._test.instances()[0].params.commit).toBeNull();
  });
});

describe('Git workbench extensions (modes, filters, split diff, conflicts, stashes, branches)', () => {
  const mk = (hash, parents, refs = [], subject = 'Commit ' + hash) => ({
    graph: '* ',
    commit: { hash, short: hash.slice(0, 7), parents, refs, subject, author: 'T', date: 'now' },
  });

  it('keeps a single topbar row, switches 4 history graph modes, and toggles filter & search lazily', async () => {
    const context = setup({
      '/api/git/log': () => ({ rows: [
        mk('aaaaaaaa', ['bbbbbbbb'], ['HEAD -> main'], 'merge work'),
        mk('bbbbbbbb', ['cccccccc'], [], 'linear 1'),
        mk('cccccccc', ['dddddddd'], [], 'linear 2'),
        mk('dddddddd', [], ['origin/releases/r1'], 'base release'),
      ] }),
    });
    await settled();
    const frame = context.frame();
    expect(frame.querySelectorAll('.git-bar')).toHaveLength(1);
    expect(frame.querySelector('.git-history-tools').hidden).toBe(true);

    context.press('历史');
    await settled();
    expect(frame.querySelector('.git-history-tools').hidden).toBe(false);
    expect(frame.querySelectorAll('.git-history .blk-toolbar')).toHaveLength(0);

    // Default compact mode passes order=topo and excludeReleases=1
    const firstLogQuery = context.get.mock.calls.filter(([p]) => p === '/api/git/log').at(-1)[1];
    expect(firstLogQuery).toMatchObject({ order: 'topo', excludeReleases: '1' });

    // Switch to smartlog and expand collapsed linear commits
    frame.querySelector('[aria-label="切换历史视图模式"]').click();
    context.doc.querySelector('.git-mode-menu .blk-menu-item:nth-child(2)').click();
    expect(frame.querySelector('.git-log-row.is-collapsed-run')).not.toBeNull();
    frame.querySelector('.git-collapsed-btn').click();
    expect(frame.querySelector('.git-log-row.is-collapsed-run')).toBeNull();
    expect(frame.querySelectorAll('.git-log-row.has-commit')).toHaveLength(4);

    // Switch to semantic lanes and verify sticky lane headers
    frame.querySelector('[aria-label="切换历史视图模式"]').click();
    context.doc.querySelector('.git-mode-menu .blk-menu-item:nth-child(4)').click();
    expect(frame.querySelector('.git-lane-headers')).not.toBeNull();

    // Filter popover toggles excludeReleases off -> re-queries log
    frame.querySelector('[aria-label="筛选与排序"]').click();
    const switchInput = context.doc.querySelector('.git-filter-menu input[type="checkbox"]');
    switchInput.click();
    await settled();
    const nextLogQuery = context.get.mock.calls.filter(([p]) => p === '/api/git/log').at(-1)[1];
    expect(nextLogQuery.excludeReleases).toBeUndefined();

    // Inline search filters commit rows and Escape closes search bar
    frame.querySelector('[aria-label="搜索提交"]').click();
    const searchIn = frame.querySelector('.git-log-search-input');
    searchIn.value = 'merge';
    searchIn.dispatchEvent(new context.win.Event('input'));
    const visibleSubjects = [...frame.querySelectorAll('.git-log-row.has-commit')]
      .filter((r) => !r.hidden).map((r) => r.querySelector('.git-subject').textContent);
    expect(visibleSubjects).toEqual(['merge work']);
    searchIn.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(frame.querySelector('.git-log-search')).toBeNull();
  });

  it('supports A..B range compare and built-in Split Diff toggling', async () => {
    const context = setup({
      '/api/git/log': () => ({ rows: [
        mk('22222222', ['11111111'], ['HEAD -> main'], 'second'),
        mk('11111111', [], [], 'first'),
      ] }),
      '/api/git/compare': (q) => ({
        base: q.base, head: q.head,
        files: [{ path: 'notes.md', status: 'M', added: 1, removed: 1, binary: false }],
        diff: NOTES_DIFF,
      }),
    });
    await settled();
    // Toggle Split Diff in Changes view
    context.frame().querySelector('.git-file[data-path="notes.md"]').click();
    await settled();
    context.frame().querySelector('[aria-label="分栏对比视图"]').click();
    await settled();
    const splitRows = context.frame().querySelectorAll('.blk-hunk-lines.is-split .blk-split-row');
    expect(splitRows.length).toBeGreaterThan(0);
    expect(context.frame().querySelector('.blk-split-half.is-del .blk-wd').textContent).toBe('One');
    expect(context.frame().querySelector('.blk-split-half.is-add .blk-wd').textContent).toBe('Two');

    // Switch to History and compare A..B
    context.press('历史');
    await settled();
    context.frame().querySelector('[aria-label="对比提交 A..B"]').click();
    const rows = context.frame().querySelectorAll('.git-log-row.has-commit');
    rows[1].click();
    rows[0].click();
    await settled();
    expect(context.get).toHaveBeenCalledWith('/api/git/compare', expect.objectContaining({ base: '11111111', head: '22222222' }));
    expect(context.frame().querySelector('.git-compare-card')).not.toBeNull();
    expect(context.frame().querySelectorAll('.blk-split-row').length).toBeGreaterThan(0);
  });

  it('renders merge conflict banner, 3-way conflict resolver, lazy stash drawer and branches tab', async () => {
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        mergeState: { kind: 'merge' }, stashCount: 1,
        files: [{ path: 'conflict.txt', staged: false, unstaged: true, conflicted: true, index: 'U', worktree: 'U' }],
      }),
      '/api/git/conflicts': () => ({
        file: 'conflict.txt', hasConflicts: true,
        blocks: [{ id: 0, oursLabel: 'HEAD', theirsLabel: 'feat', ours: 'a', theirs: 'b' }],
      }),
      '/api/git/stashes': () => ({
        stashes: [{ ref: 'stash@{0}', hash: 'abc1234', date: '1m', message: 'WIP on main' }],
      }),
      '/api/git/branches': () => ({
        branches: [
          { name: 'main', remote: false, current: true, ahead: 1, behind: 0, date: 'now', subject: 'local head', short: 'aaaaaaa' },
          { name: 'origin/main', remote: true, current: false, date: 'now', subject: 'remote main', short: 'aaaaaaa' },
          { name: 'origin/releases/20260101', remote: true, current: false, date: 'old', subject: 'release', short: 'bbbbbbb' },
        ],
      }),
    });
    await settled();
    const frame = context.frame();
    // Stashes & Branches were NOT called on initial load
    expect(context.get.mock.calls.some(([p]) => p === '/api/git/stashes' || p === '/api/git/branches')).toBe(false);
    // Conflict banner and resolver rendered
    expect(frame.querySelector('.git-conflict-banner').hidden).toBe(false);
    expect(frame.querySelector('.git-conflict-block')).not.toBeNull();
    context.press('采用传入', frame.querySelector('.git-conflict-block'));
    context.press('保存并标记已解决', frame.querySelector('.git-conflict-bar'));
    await settled();
    expect(context.send).toHaveBeenCalledWith('POST', '/api/git/resolve-conflict', expect.objectContaining({
      file: 'conflict.txt', choices: { 0: 'theirs' }, markResolved: true,
    }));

    // Lazy-expand Stash drawer
    frame.querySelector('.git-stash-toggle').click();
    await settled();
    expect(context.get).toHaveBeenCalledWith('/api/git/stashes', expect.objectContaining({ path: '/repo' }));
    expect(frame.querySelector('.git-stash-row').textContent).toContain('WIP on main');

    // Branches tab groups local, core remote and collapsed releases/*
    context.press('分支');
    await settled();
    expect(frame.querySelector('.git-branches').hidden).toBe(false);
    expect(frame.querySelector('.git-branch-releases').open).toBe(false);
    expect(frame.querySelector('.git-branch-releases summary').textContent).toContain('origin/releases/* (1)');
  });

  it('applies syntax highlighting in unified & split diffs while preserving word-diff spans, and marks search hits', async () => {
    const jsDiff = 'diff --git a/app.js b/app.js\nindex 1..2 100644\n--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n-const value = One;\n+const value = Two;\n return value;\n';
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        files: [{ path: 'app.js', staged: false, unstaged: true, index: ' ', worktree: 'M' }],
      }),
      '/api/git/diff': () => ({ diff: jsDiff }),
      '/api/git/log': () => ({ rows: [
        mk('aaaaaaaa', ['bbbbbbbb'], ['HEAD -> main'], 'highlight search hit'),
        mk('bbbbbbbb', [], [], 'other commit'),
      ] }),
    });
    context.win.hljs = {
      getLanguage: (lang) => lang === 'javascript',
      highlight: (code) => ({
        value: code.replace(/\b(const|return)\b/g, '<span class="hljs-keyword">$1</span>'),
      }),
    };
    await settled();
    const frame = context.frame();
    // Unified mode preserves prefix & word-diff on top of .hljs-keyword spans
    const uDel = frame.querySelector('.blk-line.is-del .blk-code');
    expect(uDel.textContent).toBe('-const value = One;');
    expect(uDel.querySelector('.hljs-keyword').textContent).toBe('const');
    expect(uDel.querySelector('.blk-wd').textContent).toBe('One');

    // Split mode preserves syntax tokens & .blk-wd
    frame.querySelector('[aria-label="分栏对比视图"]').click();
    await settled();
    const sAdd = frame.querySelector('.blk-split-half.is-add .blk-code');
    expect(sAdd.textContent).toBe('+const value = Two;');
    expect(sAdd.querySelector('.hljs-keyword').textContent).toBe('const');
    expect(sAdd.querySelector('.blk-wd').textContent).toBe('Two');

    // Commit search marks matching text with <mark class="git-search-mark"> and restores on Escape
    context.press('历史');
    await settled();
    frame.querySelector('[aria-label="搜索提交"]').click();
    const searchIn = frame.querySelector('.git-log-search-input');
    searchIn.value = 'search';
    searchIn.dispatchEvent(new context.win.Event('input'));
    expect(frame.querySelector('.git-subject .git-search-mark').textContent).toBe('search');
    searchIn.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(frame.querySelector('.git-subject .git-search-mark')).toBeNull();
  });

  it('merges Git and window actions into a single More menu when docked and toggles cleanly in float mode, plus marks conflict badges', async () => {
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        files: [{ path: 'conflict.js', staged: false, unstaged: true, conflicted: true, index: 'U', worktree: 'U' }],
      }),
    });
    const style = context.doc.createElement('style');
    style.textContent = CSS;
    context.doc.head.appendChild(style);
    await settled();

    const frame = context.frame();
    const gitMoreBtn = frame.querySelector('.git-more-btn');
    const winMenu = frame.querySelector('.git-bar .blk-window-menu');
    expect(context.win.getComputedStyle(gitMoreBtn).display).toBe('none');
    expect(context.win.getComputedStyle(winMenu).display).not.toBe('none');

    const sections = [...winMenu.querySelectorAll('.blk-menu-section')].map((s) => s.textContent);
    expect(sections).toEqual(['Git 操作', '窗口']);

    const fetchBtn = [...winMenu.querySelectorAll('button')].find((b) => b.textContent.includes('获取远程更新'));
    expect(fetchBtn).toBeDefined();
    fetchBtn.click();
    await settled();
    expect(context.send.mock.calls.some(([method, path, body]) => method === 'POST' && path === '/api/git/sync' && body && body.action === 'fetch')).toBe(true);

    // Switching to float hides .blk-window-menu and shows .git-more-btn
    const floatBtn = [...winMenu.querySelectorAll('button')].find((b) => b.textContent === '浮动窗口');
    floatBtn.click();
    expect(context.win.getComputedStyle(winMenu).display).toBe('none');
    expect(context.win.getComputedStyle(gitMoreBtn).display).not.toBe('none');

    // Conflict file row has .git-badge.is-conflict with '!' glyph (disambiguated from untracked '?')
    const conflictBadge = frame.querySelector('.git-file .git-badge');
    expect(conflictBadge.classList.contains('is-conflict')).toBe(true);
    expect(conflictBadge.classList.contains('git-badge-u')).toBe(true);
    expect(conflictBadge.textContent).toBe('!');
    // Refresh-failed button is a direct child of .git-bar (never clipped inside .git-bar-left)
    expect(frame.querySelector('.git-bar-left .git-refresh-failed')).toBeNull();
    expect(frame.querySelector('.git-bar > .git-refresh-failed')).not.toBeNull();
  });

  it('disables repo controls and renders a retry button when not in a git repository, and shows ? for untracked files', async () => {
    const errCtx = setup({ '/api/git/status': () => Promise.reject(new Error('not_a_git_repository')) });
    await settled();
    const errFrame = errCtx.frame();
    expect(errFrame.querySelector('.git-branch-btn').disabled).toBe(true);
    expect(errFrame.querySelector('.git-state button')).not.toBeNull();
    errFrame.querySelector('.git-state button').click();
    await settled();
    expect(errCtx.get.mock.calls.filter(([p]) => p === '/api/git/status').length).toBeGreaterThanOrEqual(2);

    const okCtx = setup();
    await settled();
    const untrackedBadge = okCtx.frame().querySelector('.git-file[data-path="new.txt"] .git-badge');
    expect(untrackedBadge.textContent).toBe('?');
  });

  it('highlights full ancestor chain on commit hover while dimming unrelated branches without dimming pass-through SVG rails', async () => {
    const context = setup({
      '/api/git/log': () => ({ rows: [
        mk('merge', ['feat', 'main'], ['HEAD -> main'], 'Merge feat into main'),
        mk('feat', ['base'], [], 'Feature work'),
        mk('main', ['base'], [], 'Mainline work'),
        mk('base', [], [], 'Common ancestor'),
      ] }),
    });
    const style = context.doc.createElement('style');
    style.textContent = CSS;
    context.doc.head.appendChild(style);
    await settled();
    context.press('历史');
    await settled();

    const frame = context.frame();
    const log = frame.querySelector('.git-log');
    const rows = [...frame.querySelectorAll('.git-log-row.has-commit')];
    const [mergeRow, featRow, mainRow, baseRow] = rows;

    featRow.dispatchEvent(new context.win.MouseEvent('mouseenter'));
    expect(log.classList.contains('is-tracing')).toBe(true);
    expect(featRow.classList.contains('is-traced')).toBe(true);
    expect(featRow.classList.contains('is-dimmed')).toBe(false);
    expect(baseRow.classList.contains('is-traced')).toBe(true);
    expect(baseRow.classList.contains('is-dimmed')).toBe(false);

    expect(mergeRow.classList.contains('is-dimmed')).toBe(true);
    expect(mergeRow.classList.contains('is-traced')).toBe(false);
    expect(mainRow.classList.contains('is-dimmed')).toBe(true);
    expect(mainRow.classList.contains('is-traced')).toBe(false);

    // Dimming targets child content rather than row wrapper opacity
    expect(context.win.getComputedStyle(mergeRow.querySelector('.git-subject')).opacity).toBe('0.36');
    expect(context.win.getComputedStyle(mergeRow).opacity).not.toBe('0.36');

    // Downward ancestor edge feat -> base is traced; upward descendant edge merge -> feat is not
    const featToBase = [...frame.querySelectorAll('.git-graph-edge')].find((e) => e.dataset.from.split(' ').includes('feat') && e.dataset.to === 'base');
    const mergeToFeat = [...frame.querySelectorAll('.git-graph-edge')].find((e) => e.dataset.from.split(' ').includes('merge') && e.dataset.to === 'feat');
    expect(featToBase.classList.contains('is-traced')).toBe(true);
    expect(mergeToFeat.classList.contains('is-traced')).toBe(false);

    log.dispatchEvent(new context.win.MouseEvent('mouseleave'));
    expect(log.classList.contains('is-tracing')).toBe(false);
    rows.forEach((r) => {
      expect(r.classList.contains('is-traced')).toBe(false);
      expect(r.classList.contains('is-dimmed')).toBe(false);
    });
  });

  it('renders icon-style HEAD badge, double-ring dot, row highlight, detail badge, and merges co-located master + origin/master + origin/HEAD', async () => {
    const HEAD_HASH = 'aaaaaaaaaaaaaaaa';
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'master', upstream: 'origin/master', ahead: 0, behind: 0, detached: false,
        remotes: ['origin'],
        head: { hash: 'aaaaaaa', fullHash: HEAD_HASH, subject: 'Head commit' },
        files: [],
      }),
      '/api/git/log': () => ({
        rows: [
          mk('bbbbbbbb', [HEAD_HASH], ['feat/side'], 'Other branch commit'),
          mk(HEAD_HASH, [], ['HEAD -> master', 'origin/master', 'origin/HEAD'], 'Head commit'),
        ],
      }),
      '/api/git/show': () => ({
        diff: HEAD_HASH + '\nT <t@e>\nnow\n\nHead commit\n',
        files: [],
      }),
    });
    await settled();
    context.press('历史');
    await settled();

    const frame = context.frame();
    const rows = [...frame.querySelectorAll('.git-log-row.has-commit')];
    const [otherRow, headRow] = rows;

    expect(otherRow.classList.contains('is-head')).toBe(false);
    expect(headRow.classList.contains('is-head')).toBe(true);
    expect(headRow.dataset.head).toBe('true');
    expect(headRow.querySelector('.git-graph-dot').classList.contains('is-head')).toBe(true);

    // master + origin/master + origin/HEAD merged into one synced HEAD badge without +N menu
    expect(headRow.querySelector('.git-ref-more')).toBeNull();
    const badge = headRow.querySelector('.git-log-labels > .git-ref');
    expect(badge.classList.contains('is-head')).toBe(true);
    expect(badge.classList.contains('is-synced')).toBe(true);
    expect(badge.querySelector('.git-ref-icon.is-head-icon svg')).not.toBeNull();
    expect(badge.querySelector('.git-ref-icon.is-sync-icon svg')).not.toBeNull();
    expect(badge.textContent).toBe('master');
    expect(badge.title).toContain('origin/master');
    expect(badge.title).toContain('origin/HEAD');

    // Detail card shows HEAD badge
    headRow.click();
    await settled();
    const detailBadge = frame.querySelector('.git-commit-card [data-head-badge="true"]');
    expect(detailBadge).not.toBeNull();
    expect(detailBadge.textContent).toBe('master');
  });

  it('highlights detached HEAD in yellow and shows short hash in topbar', async () => {
    const HEAD_HASH = 'dddddddddddddddd';
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: null, upstream: null, ahead: 0, behind: 0, detached: true,
        remotes: ['origin'],
        head: { hash: 'ddddddd', fullHash: HEAD_HASH, subject: 'Detached commit' },
        files: [],
      }),
      '/api/git/log': () => ({
        rows: [
          mk(HEAD_HASH, [], ['origin/main', 'main', 'HEAD', 'origin/HEAD'], 'Detached commit'),
        ],
      }),
    });
    await settled();
    const frame = context.frame();
    expect(frame.querySelector('.git-branch-btn .blk-btn-label').textContent).toBe('分离 HEAD · ddddddd');

    context.press('历史');
    await settled();
    const row = frame.querySelector('.git-log-row.has-commit');
    expect(row.classList.contains('is-head')).toBe(true);
    expect(row.classList.contains('is-head-detached')).toBe(true);
    expect(row.querySelector('.git-graph-dot.is-head.is-detached')).not.toBeNull();
    const firstBadge = row.querySelector('.git-log-labels > .git-ref');
    expect(firstBadge.classList.contains('is-head')).toBe(true);
    expect(firstBadge.classList.contains('is-detached')).toBe(true);
    expect(firstBadge.textContent).toBe('HEAD');
    expect(row.querySelector('.git-ref-more').textContent).toBe('+1');
    const menuRefs = [...row.querySelectorAll('.git-ref-menu .git-ref')];
    expect(menuRefs).toHaveLength(2);
    expect(menuRefs[1].querySelector('.git-ref-sync-meta').textContent).toBe('origin');
  });

  it('shows edge floating ↑ HEAD / ↓ HEAD pill when scrolled off-screen and jumps back via pill, toolbar button, or shortcut h', async () => {
    const HEAD_HASH = '1111111111111111';
    const rowsData = [];
    for (let i = 0; i < 20; i += 1) {
      const h = String(i).padStart(16, 'a');
      if (i === 10) rowsData.push(mk(HEAD_HASH, [String(i + 1).padStart(16, 'a')], ['HEAD -> main'], 'HEAD target'));
      else rowsData.push(mk(h, i < 19 ? [String(i + 1).padStart(16, 'a')] : [], [], 'Commit ' + i));
    }
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        remotes: [],
        head: { hash: '1111111', fullHash: HEAD_HASH, subject: 'HEAD target' },
        files: [],
      }),
      '/api/git/log': () => ({ rows: rowsData }),
    });
    await settled();
    context.press('历史');
    await settled();

    const frame = context.frame();
    const log = frame.querySelector('.git-log');
    const pill = frame.querySelector('.git-head-jump');
    const jumpBtn = frame.querySelector('.git-head-jump-btn');
    const allRows = [...frame.querySelectorAll('.git-log-row.has-commit')];

    // Mock geometry in jsdom so scrollTop/offsetTop comparisons run
    Object.defineProperty(log, 'clientHeight', { value: 160, configurable: true });
    allRows.forEach((r, idx) => {
      Object.defineProperty(r, 'offsetTop', { value: idx * 32, configurable: true });
      Object.defineProperty(r, 'offsetHeight', { value: 32, configurable: true });
    });

    // 1. At top (scrollTop = 0), HEAD at y = 320 is below viewport -> ↓ HEAD (RAF-coalesced)
    const rafQueue = [];
    context.win.requestAnimationFrame = vi.fn((fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    });
    const flushRaf = () => {
      while (rafQueue.length) rafQueue.shift()();
    };
    const replaceSpy = vi.spyOn(pill, 'replaceChildren');

    log.scrollTop = 0;
    for (let i = 0; i < 6; i++) log.dispatchEvent(new context.win.Event('scroll'));
    // Multiple scroll events within a frame coalesce into a single rAF callback
    expect(context.win.requestAnimationFrame).toHaveBeenCalledTimes(1);
    flushRaf();
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.direction).toBe('down');
    expect(pill.textContent).toContain('↓');
    expect(pill.textContent).toContain('HEAD');
    expect(jumpBtn.classList.contains('has-badge')).toBe(true);
    const mutationsAfterFirstDown = replaceSpy.mock.calls.length;
    expect(mutationsAfterFirstDown).toBe(1);

    // Scrolling within the same 'down' state must NOT rebuild pill DOM again
    log.scrollTop = 24;
    log.dispatchEvent(new context.win.Event('scroll'));
    flushRaf();
    expect(replaceSpy).toHaveBeenCalledTimes(mutationsAfterFirstDown);

    // 2. Scroll past HEAD (scrollTop = 420), HEAD at y = 320..352 is above viewport -> ↑ HEAD
    log.scrollTop = 420;
    log.dispatchEvent(new context.win.Event('scroll'));
    flushRaf();
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.direction).toBe('up');
    expect(pill.textContent).toContain('↑');
    expect(replaceSpy).toHaveBeenCalledTimes(mutationsAfterFirstDown + 1);

    // 3. Click floating pill -> scrolls HEAD back into view and hides pill
    pill.click();
    expect(pill.hidden).toBe(true);
    expect(jumpBtn.classList.contains('has-badge')).toBe(false);
    expect(allRows[10].classList.contains('is-head-pulse')).toBe(true);

    // 4. Scroll off-screen again and press shortcut `h`
    log.scrollTop = 0;
    log.dispatchEvent(new context.win.Event('scroll'));
    flushRaf();
    expect(pill.hidden).toBe(false);
    log.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'h', bubbles: true }));
    expect(pill.hidden).toBe(true);
  });

  it('clears search/branch filter and reloads to locate HEAD when HEAD was filtered out', async () => {
    const HEAD_HASH = 'aaaaaaaaaaaaaaaa';
    let lastQuery = null;
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        remotes: [],
        head: { hash: 'aaaaaaa', fullHash: HEAD_HASH, subject: 'Head commit' },
        files: [],
      }),
      '/api/git/log': (query) => {
        lastQuery = query;
        if (query.search === 'nope') return { rows: [] };
        return { rows: [mk(HEAD_HASH, [], ['HEAD -> main'], 'Head commit')] };
      },
    });
    await settled();
    context.press('历史');
    await settled();

    const frame = context.frame();
    frame.querySelector('.git-search-toggle').click();
    const searchInput = frame.querySelector('.git-log-search-input');
    searchInput.value = 'nope';
    searchInput.dispatchEvent(new context.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settled();
    expect(lastQuery.search).toBe('nope');
    expect(frame.querySelectorAll('.git-log-row.has-commit')).toHaveLength(0);

    frame.querySelector('.git-head-jump-btn').click();
    await settled();
    expect(lastQuery.search).toBeUndefined();
    const headRow = frame.querySelector('.git-log-row.is-head');
    expect(headRow).not.toBeNull();
    expect(headRow.dataset.hash).toBe(HEAD_HASH);
  });

  it('disconnects historyResize before observing a rebuilt .git-log and on dispose', async () => {
    let logVersion = 1;
    const context = setup({
      '/api/git/status': (query) => ({
        root: query.path || '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        head: { hash: 'h' + logVersion, fullHash: 'h' + logVersion, subject: 's' + logVersion },
        files: [],
      }),
      '/api/git/log': () => ({
        rows: [mk('a'.repeat(15) + logVersion, [], ['HEAD -> main'], 'Commit v' + logVersion)],
      }),
    });
    await settled();

    const instances = [];
    class FakeResizeObserver {
      constructor(cb) {
        this.cb = cb;
        this.observed = new Set();
        this.disconnectCalls = 0;
        instances.push(this);
      }
      observe(el) { this.observed.add(el); }
      unobserve(el) { this.observed.delete(el); }
      disconnect() { this.disconnectCalls += 1; this.observed.clear(); }
    }
    context.win.ResizeObserver = FakeResizeObserver;
    context.win.BlockHost.open('git', { path: '/repo-ro' });
    await settled();

    const roInst = context.win.BlockHost._test.instances().find((i) => i.params.path === '/repo-ro');
    const roFrame = roInst.frame;
    const historyView = roFrame.querySelector('.git-history');
    expect(instances).toHaveLength(1);
    const observer = instances[0];
    expect(observer.observed.has(historyView)).toBe(true);

    context.press('历史', roFrame);
    await settled();
    const firstLog = roFrame.querySelector('.git-log');
    expect(firstLog).not.toBeNull();
    expect(observer.observed.has(firstLog)).toBe(true);
    expect(observer.observed.has(historyView)).toBe(true);
    const disconnectsAfterFirst = observer.disconnectCalls;
    expect(disconnectsAfterFirst).toBeGreaterThanOrEqual(1);

    // Refresh history with a new commit so renderHistoryData replaces .git-log
    logVersion = 2;
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    const secondLog = roFrame.querySelector('.git-log');
    expect(secondLog).not.toBeNull();
    expect(secondLog).not.toBe(firstLog);
    expect(observer.disconnectCalls).toBeGreaterThan(disconnectsAfterFirst);
    expect(observer.observed.has(firstLog)).toBe(false);
    expect(observer.observed.has(secondLog)).toBe(true);
    expect(observer.observed.has(historyView)).toBe(true);

    // Disposing the block disconnects ResizeObserver completely
    roInst.impl.dispose();
    expect(observer.observed.size).toBe(0);
  });

  it('ignores stale branch responses and preserves .git-branches-search value, selection, and focus across status polls', async () => {
    let statusTick = 0;
    const pendingBranchResolvers = [];
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: statusTick, behind: 0, detached: false,
        head: { hash: 'aaaaaaa', subject: 'head' },
        files: statusTick > 0 ? [{ path: 'f' + statusTick + '.txt', staged: false, unstaged: true, index: ' ', worktree: 'M' }] : [],
      }),
      '/api/git/branches': () => new Promise((resolve) => {
        pendingBranchResolvers.push(resolve);
      }),
    });
    await settled();
    const frame = context.frame();

    // Open Branches tab and resolve initial response
    context.press('分支');
    expect(pendingBranchResolvers).toHaveLength(1);
    pendingBranchResolvers.shift()({
      branches: [
        { name: 'main', remote: false, current: true, date: 'now', subject: 'base', short: '1111111' },
        { name: 'feat/search', remote: false, current: false, date: 'now', subject: 'search ui', short: '2222222' },
        { name: 'chore/docs', remote: false, current: false, date: 'now', subject: 'docs', short: '3333333' },
      ],
    });
    await settled();

    const searchIn = frame.querySelector('.git-branches-search');
    expect(searchIn).not.toBeNull();
    // Let BlockHost's initial mount autofocus timer finish before user focuses branch search
    await new Promise((resolve) => setTimeout(resolve, 40));
    searchIn.focus();
    searchIn.value = 'feat';
    searchIn.setSelectionRange(1, 3);
    searchIn.dispatchEvent(new context.win.Event('input', { bubbles: true }));
    expect([...frame.querySelectorAll('.git-branch-name')].map((n) => n.textContent)).toEqual(['feat/search']);

    // Poll #1 (slow / stale response)
    statusTick = 1;
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    expect(pendingBranchResolvers).toHaveLength(1);
    const resolveStale = pendingBranchResolvers.shift();

    // Poll #2 (newer response)
    statusTick = 2;
    context.win.dispatchEvent(new context.win.Event('focus'));
    await settled();
    expect(pendingBranchResolvers).toHaveLength(1);
    const resolveLatest = pendingBranchResolvers.shift();

    // Latest resolves first
    resolveLatest({
      branches: [
        { name: 'main', remote: false, current: true, date: 'now', subject: 'base', short: '1111111' },
        { name: 'feat/search', remote: false, current: false, date: 'now', subject: 'search ui', short: '2222222' },
        { name: 'feat/new-ui', remote: false, current: false, date: 'now', subject: 'new ui', short: '4444444' },
      ],
    });
    await settled();

    // Stale resolves later and must be ignored
    resolveStale({
      branches: [
        { name: 'main', remote: false, current: true, date: 'now', subject: 'base', short: '1111111' },
        { name: 'feat/stale-branch', remote: false, current: false, date: 'old', subject: 'stale', short: '9999999' },
      ],
    });
    await settled();

    // Search input DOM node, value, selection, and focus are all preserved intact
    const searchAfter = frame.querySelector('.git-branches-search');
    expect(searchAfter).toBe(searchIn);
    expect(context.doc.activeElement).toBe(searchIn);
    expect(searchAfter.value).toBe('feat');
    expect(searchAfter.selectionStart).toBe(1);
    expect(searchAfter.selectionEnd).toBe(3);

    // Filtered rows reflect the latest response, never the stale one
    const names = [...frame.querySelectorAll('.git-branch-name')].map((n) => n.textContent);
    expect(names).toEqual(['feat/search', 'feat/new-ui']);
  });

  it('disables merge for HEAD/ancestors in commit menu, names target branch, clears logRef on merge, and handles up_to_date/squash feedback', async () => {
    let mergeCalls = 0;
    let mergeReply = () => ({ status: 'ok', head: 'eeeeeeeeeeeeeeee' });
    let headHash = 'aaaaaaaaaaaaaaaa';
    const context = setup({
      '/api/git/status': () => ({
        root: '/repo', branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        head: { hash: headHash.slice(0, 7), fullHash: headHash, subject: 'head' },
        files: [{ path: 'notes.md', staged: false, unstaged: true, index: ' ', worktree: 'M' }],
      }),
      '/api/git/branches': () => ({
        branches: [
          { name: 'main', remote: false, current: true, date: 'now', subject: 'head', short: 'aaaaaaa' },
          { name: 'feat', remote: false, current: false, date: 'now', subject: 'side work', short: 'ddddddd' },
        ],
      }),
      '/api/git/log': () => ({
        rows: [
          mk('aaaaaaaaaaaaaaaa', ['bbbbbbbb'], ['HEAD -> main'], 'head commit'),
          mk('bbbbbbbbbbbbbbbb', ['cccccccc'], [], 'ancestor commit'),
          mk('dddddddddddddddd', ['cccccccc'], ['feat'], 'side commit'),
          mk('cccccccccccccccc', [], [], 'common base'),
        ].map((r) => ({
          ...r,
          commit: {
            ...r.commit,
            parents: r.commit.parents.map((p) => (p.length === 8 ? p + p : p)),
          },
        })),
      }),
    });
    const toastHost = context.doc.createElement('div');
    toastHost.id = 'ms-toast';
    toastHost.className = 'ms-toast';
    context.doc.body.appendChild(toastHost);

    context.send.mockImplementation(async (method, path, body) => {
      if (path === '/api/git/merge') {
        mergeCalls += 1;
        return mergeReply(body);
      }
      return {};
    });

    await settled();
    const frame = context.frame();

    // View branch 'feat' in history first (sets logRef='feat'), then switch back via merge
    context.press('分支');
    await settled();
    const featRow = [...frame.querySelectorAll('.git-branch-row')].find((r) => r.querySelector('.git-branch-name')?.textContent === 'feat');
    featRow.querySelector('[aria-label="在历史中查看此分支"]').click();
    await settled();
    expect(frame.querySelector('.git-log-scope-bar')).not.toBeNull();

    // Check commit context menu on HEAD (disabled), ancestor (disabled), and side branch (enabled)
    const rows = [...frame.querySelectorAll('.git-log-row.has-commit')];
    const openMenuFor = (row) => {
      row.dispatchEvent(new context.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));
      return context.doc.querySelector('.git-commit-menu');
    };

    const headMenu = openMenuFor(rows[0]);
    const headMergeBtn = [...headMenu.querySelectorAll('.blk-menu-item')].find((b) => b.textContent.includes('合并到'));
    expect(headMergeBtn.disabled).toBe(true);
    expect(headMergeBtn.textContent).toContain('合并到 main（当前提交）');

    const ancMenu = openMenuFor(rows[1]);
    const ancMergeBtn = [...ancMenu.querySelectorAll('.blk-menu-item')].find((b) => b.textContent.includes('合并到'));
    expect(ancMergeBtn.disabled).toBe(true);
    expect(ancMergeBtn.textContent).toContain('合并到 main（已包含）');

    const sideMenu = openMenuFor(rows[2]);
    const sideMergeBtn = [...sideMenu.querySelectorAll('.blk-menu-item')].find((b) => b.textContent.includes('合并到'));
    expect(sideMergeBtn.disabled).toBe(false);
    expect(sideMergeBtn.textContent).toContain('合并到当前分支（main）');

    // Click enabled merge item on side commit -> sends POST /api/git/merge, clears logRef, shows toast
    sideMergeBtn.click();
    await settled();
    expect(mergeCalls).toBe(1);
    expect(context.send).toHaveBeenCalledWith('POST', '/api/git/merge', expect.objectContaining({
      source: 'dddddddddddddddd', strategy: 'no-ff', path: '/repo',
    }));
    expect(frame.querySelector('.git-log-scope-bar')).toBeNull();
    expect(toastHost.textContent).toContain('已将 ddddddd 合并到 main');

    // Branches tab merge when backend returns up_to_date
    mergeReply = () => ({ status: 'up_to_date', alreadyUpToDate: true });
    context.press('分支');
    await settled();
    context.press('合并');
    await settled();
    expect(toastHost.textContent).toContain('当前分支 main 已包含 feat，无需合并');

    // Legacy Node fallback: status='ok' with 'Already up to date.' output
    mergeReply = () => ({ status: 'ok', output: 'Already up to date.' });
    context.press('合并');
    await settled();
    expect(toastHost.textContent).toContain('当前分支 main 已包含 feat，无需合并');

    // Squash merge via dialog switches to Changes view and prompts to commit
    mergeReply = () => ({ status: 'ok', squashed: true, hasChanges: true });
    const moreWinMenu = frame.querySelector('.blk-window-menu');
    const mergeDialogBtn = [...moreWinMenu.querySelectorAll('button')].find((b) => b.textContent.includes('合并分支'));
    mergeDialogBtn.click();
    await settled();
    const dialog = context.doc.querySelector('.git-action-dialog');
    expect(dialog).not.toBeNull();
    const squashRadio = [...dialog.querySelectorAll('input[type="radio"]')].find((r) => r.value === 'squash');
    squashRadio.checked = true;
    squashRadio.dispatchEvent(new context.win.Event('change', { bubbles: true }));
    context.press('开始合并', dialog);
    await settled();
    expect(context.send).toHaveBeenCalledWith('POST', '/api/git/merge', expect.objectContaining({
      source: 'feat', strategy: 'squash', path: '/repo',
    }));
    expect(frame.querySelector('.git-changes').hidden).toBe(false);
    expect(toastHost.textContent).toContain('已将 feat 压缩合并到暂存区，请提交');
  });
});
