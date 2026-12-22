import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync('plugins/notifications/client/js/notifications.js', 'utf8');
let dom;

afterEach(() => {
  dom?.window.close();
  dom = null;
  vi.useRealTimers();
});

describe('window preview feedback', () => {
  function setup() {
    dom = new JSDOM('<div class="tree-session-group"><div class="tree-session-row" data-server-id="local" data-session="$1" data-entity-name="work"><button class="tree-item">work</button></div>'
      + '<div class="tree-window-list"><div id="source" class="tree-window-row" data-server-id="local" data-window="@5" data-window-index="5"><button class="tree-item">review</button></div>'
      + '<div id="other" class="tree-window-row" data-server-id="local" data-window="@0" data-window-index="0"><button class="tree-item">current</button></div></div></div>',
    { url: 'https://panel.example/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    win.Date.now = () => Date.now();
    let context = ['local', 'test:1', '@0'];
    win.FilePreview = { blockDock: { context: () => context.join('\0') } };
    win.Api = { activeServerId: () => 'local' };
    win.AppShell = { workspace: () => ({ instanceId: 'test:1' }) };
    win.api = { post: vi.fn(async () => ({})) };
    win.eval(source);
    const notice = { id: 'git-source', type: 'git', path: '/repo', commit: 'abcd1234', serverId: 'local', session: 'work', windowIndex: 5,
      windowName: 'review', message: '提交预览已加入所属窗口的侧栏：abcd1234', target: { serverId: 'local', sessionId: '$1', instanceId: 'test:1', windowId: '@5', paneId: '%7' } };
    return { win, panel: win.NotificationPanel, notice, visit: () => { context = ['local', 'test:1', '@5']; } };
  }

  it('puts a persistent View action on the exact source row and acknowledges a successful open', async () => {
    const { win, panel, notice } = setup();
    notice.type = 'document';
    const open = vi.fn(async () => true);
    panel.addPreview(notice, open);
    const row = win.document.querySelector('#source');
    const view = row.querySelector('.preview-window-view');
    expect(view?.textContent).toBe('查看');
    expect(win.document.querySelector('#other .preview-window-notice')).toBeNull();
    panel.syncAttention();
    expect(row.querySelector('.preview-window-view')).toBe(view);
    view.click(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(open).toHaveBeenCalledOnce();
    expect(panel.unreadCount()).toBe(0);
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    expect(win.api.post).not.toHaveBeenCalled();
  });

  it('suppresses document and Git reminders for the visible current window without marking history read', () => {
    const { win, panel, notice, visit } = setup();
    panel.addPreview(notice);
    expect(win.document.querySelector('#source .preview-window-notice')).not.toBeNull();
    visit(); panel.syncAttention();
    expect(win.document.querySelector('#source .preview-window-notice')).toBeNull();
    panel.addDocument({ ...notice, id: 'current-document', type: 'document', path: '/report.md' });
    expect(win.document.querySelector('#source .preview-window-notice')).toBeNull();
    expect(win.document.querySelector('.notify-breathe')).toBeNull();
    expect(panel.unreadCount()).toBe(2);
    expect(JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1')).every(n => !n.read)).toBe(true);
  });

  it('clears a background arrival when the current window becomes visible', () => {
    const { win, panel, notice, visit } = setup();
    visit();
    Object.defineProperty(win.document, 'visibilityState', { value: 'hidden', configurable: true });
    panel.addPreview(notice);
    expect(win.document.querySelector('#source .preview-window-notice')).not.toBeNull();
    Object.defineProperty(win.document, 'visibilityState', { value: 'visible', configurable: true });
    win.document.dispatchEvent(new win.Event('visibilitychange'));
    expect(win.document.querySelector('#source .preview-window-notice')).toBeNull();
    expect(panel.unreadCount()).toBe(1);
  });

  it('merges commits from one repository into the newest View action and saved history entry', async () => {
    const { win, panel, notice } = setup();
    const older = vi.fn(async () => false);
    const newest = vi.fn(async () => false);
    panel.addPreview(notice, older);
    const next = { ...notice, id: 'next-commit', commit: '22222222' };
    panel.addPreview(next, newest);
    expect(panel.unreadCount()).toBe(1);
    expect(win.document.querySelector('.preview-window-label').textContent).toBe('提交 22222222');
    const saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved).toHaveLength(1);
    expect(saved[0].commit).toBe('22222222');
    win.document.querySelector('.preview-window-view').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(newest).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
    panel.addPreview(next, newest);
    expect(win.document.querySelector('.preview-window-notice')).toBeNull();
  });

  it('refreshes one file notice without allowing an older open to mark its new arrival read', async () => {
    const { win, panel, notice } = setup();
    let finish;
    const first = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const newest = vi.fn(async () => false);
    const file = { ...notice, type: 'document', path: '/report.md' };
    panel.addDocument(file, first);
    win.document.querySelector('.preview-window-view').click();
    panel.addDocument({ ...file, fragment: 'new-section', read: false }, newest);
    finish(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(panel.unreadCount()).toBe(1);
    const saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved).toHaveLength(1);
    expect(saved[0].fragment).toBe('new-section');
    win.document.querySelector('.preview-window-view').click();
    expect(newest).toHaveBeenCalledOnce();
  });

  it('consolidates old saved duplicates while keeping other windows, repositories and files distinct', () => {
    const { win, notice } = setup();
    const latest = { ...notice, id: 'latest', commit: '22222222' };
    const distinct = [
      { ...notice, id: 'another-window', target: { ...notice.target, windowId: '@0' } },
      { ...notice, id: 'another-server', serverId: 'remote' },
      { ...notice, id: 'another-instance', target: { ...notice.target, instanceId: 'other:1' } },
      { ...notice, id: 'another-repo', path: '/other/repo' },
      { ...notice, id: 'one-file', type: 'document', path: '/one.md' },
      { ...notice, id: 'two-file', type: 'document', path: '/two.md' },
    ];
    win.localStorage.setItem('anymux_document_notifications_v1', JSON.stringify([latest, notice, ...distinct]));
    win.eval(source);
    expect(win.NotificationPanel.unreadCount()).toBe(7);
    const saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved).toHaveLength(7);
    expect(saved[0].commit).toBe('22222222');
  });

  it('dismisses the current window reminder batch on View, preserving unread history and later arrivals', async () => {
    const { win, panel, notice } = setup();
    let finish;
    const open = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    panel.addPreview({ ...notice, id: 'older', type: 'document', path: '/older.md' });
    panel.addPreview(notice, open);
    const row = win.document.querySelector('#source');
    row.querySelector('.preview-window-view').click();
    expect(open).toHaveBeenCalledOnce();
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    expect(panel.unreadCount()).toBe(2);
    const newer = { ...notice, id: 'newer', commit: '22222222' };
    panel.addPreview(newer);
    finish(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(row.querySelector('.preview-window-label').textContent).toBe('提交 22222222');
    expect(panel.unreadCount()).toBe(2);
    win.eval(source);
    win.NotificationPanel.syncAttention();
    expect(row.querySelector('.preview-window-label').textContent).toBe('提交 22222222');
    expect(win.NotificationPanel.unreadCount()).toBe(2);
    win.NotificationPanel.previewViewed({ type: 'git', path: '/repo', commit: '22222222', contextKey: ['local', 'test:1', '@5'].join('\0') });
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    expect(win.NotificationPanel.unreadCount()).toBe(1);
  });

  it('evicts old previews with the persisted history limit, retaining ordinary server notifications', () => {
    const { win, panel, notice } = setup();
    panel.handleServerPush([{ id: 'server-notice', session: 'work', windowIndex: 0, timestamp: Date.now(), read: false }]);
    panel.addPreview(notice);
    for (let i = 0; i < 50; i += 1) panel.addPreview({ ...notice, id: 'recent-' + i, path: '/repo-' + i, read: true });
    expect(panel.unreadCount()).toBe(1);
    expect(win.document.querySelector('.preview-window-notice')).toBeNull();
    expect(JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'))).toHaveLength(50);
  });

  it('acknowledges only reminders from the same server, tmux instance and window', () => {
    const { win, panel, notice } = setup();
    panel.addPreview({ ...notice, id: 'remote', serverId: 'remote' });
    panel.addPreview({ ...notice, id: 'old-instance', target: { ...notice.target, instanceId: 'old:1' } });
    panel.addPreview({ ...notice, id: 'other-window', target: { ...notice.target, windowId: '@0' } });
    panel.addPreview(notice, async () => false);
    win.document.querySelector('#source .preview-window-view').click();
    const saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved.filter(n => n.reminderSeen).map(n => n.id)).toEqual([notice.id]);
    expect(win.document.querySelector('#other .preview-window-notice')).toBeNull();
  });

  it('stops pulsing after its deadline even when the sidebar keeps refreshing', () => {
    vi.useFakeTimers();
    const { win, panel, notice } = setup();
    panel.addPreview(notice, () => true);
    expect(win.document.querySelector('#source').classList.contains('notify-breathe')).toBe(true);
    vi.advanceTimersByTime(10000);
    panel.syncAttention(); panel.syncAttention();
    expect(win.document.querySelector('.notify-breathe')).toBeNull();
    expect(win.document.querySelector('#source .preview-window-notice')).not.toBeNull();
  });

  it('stops the source window animation when it is visited and clears a viewed preview', () => {
    const { win, panel, notice, visit } = setup();
    panel.addPreview(notice);
    visit(); panel.syncAttention();
    expect(win.document.querySelector('.notify-breathe')).toBeNull();
    panel.previewViewed({ type: 'git', path: '/repo', commit: 'abcd1234', contextKey: ['local', 'test:1', '@5'].join('\0') });
    expect(panel.unreadCount()).toBe(0);
    expect(JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'))[0].read).toBe(true);
  });

  it('attaches a collapsed window reminder to its session and preserves failed opens for retry', async () => {
    const { win, panel, notice } = setup();
    win.document.querySelector('.tree-window-list').remove();
    panel.addPreview(notice, async () => false);
    const view = win.document.querySelector('.tree-session-row .preview-window-view');
    expect(view).not.toBeNull();
    view.click(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(panel.unreadCount()).toBe(1);
    expect(view.disabled).toBe(false);
  });

  it('closes the mobile workspace menu before opening a preview', async () => {
    const { win, panel, notice } = setup();
    win.AppShell.closeMobileWorkspaceSheet = vi.fn();
    panel.addPreview(notice, async () => true);
    win.document.querySelector('.preview-window-view').click();
    expect(win.AppShell.closeMobileWorkspaceSheet).toHaveBeenCalledWith({ restoreFocus: false });
  });

  it('finds a moved window in its current collapsed session', () => {
    const { win, panel, notice } = setup();
    win.document.querySelector('.tree-window-list').remove();
    win.document.querySelector('.tree-session-row').dataset.session = '$9';
    win.AppShell.workspace = () => ({ instanceId: 'test:1', sessions: [{ id: '$9', windows: [{ id: '@5' }] }] });
    panel.addPreview(notice, async () => true);
    expect(win.document.querySelector('.tree-session-row .preview-window-view')).not.toBeNull();
  });

  it('dismisses floating reminders with the × button without marking bell history read, and ignores WORKTREE ping-pong', () => {
    const { win, panel, notice } = setup();
    panel.addPreview(notice, async () => true);
    const row = win.document.querySelector('#source');
    const dismissBtn = row.querySelector('.preview-window-dismiss');
    expect(dismissBtn).not.toBeNull();

    dismissBtn.click();
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    expect(panel.unreadCount()).toBe(1);
    const saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved.every(n => n.reminderSeen)).toBe(true);

    // Subsequent WORKTREE ping-pong does not resurrect an already-seen repo batch
    panel.addPreview({ ...notice, id: 'git-worktree', commit: 'WORKTREE', message: '工作区有 1 处待审阅变更' });
    expect(row.querySelector('.preview-window-notice')).toBeNull();

    // New real commit brings a fresh reminder, clickable on the card body too
    const openNewest = vi.fn(async () => true);
    panel.addPreview({ ...notice, id: 'git-commit-2', commit: '99998888', message: '新提交' }, openNewest);
    const nextCard = row.querySelector('.preview-window-notice');
    expect(nextCard).not.toBeNull();
    nextCard.click();
    expect(openNewest).toHaveBeenCalledOnce();
    expect(row.querySelector('.preview-window-notice')).toBeNull();
  });

  it('updates WORKTREE notice target pane when a newer pane reports changes without resurrecting dismissed reminders', () => {
    const { win, panel, notice } = setup();
    const row = win.document.querySelector('#source');
    const worktreeBase = {
      ...notice,
      id: 'git-worktree',
      commit: 'WORKTREE',
      paneId: '%10',
      target: { ...notice.target, paneId: '%10' },
      message: '工作区有 1 处待审阅变更',
    };
    panel.addPreview(worktreeBase);
    expect(row.querySelector('.preview-window-notice')).not.toBeNull();

    // Another pane in the same window finishes with dirty worktree while reminder is still visible
    panel.addPreview({
      ...worktreeBase,
      paneId: '%15',
      dirtyCount: 3,
      message: '工作区有 3 处待审阅变更',
      target: { ...notice.target, paneId: '%15' },
    });
    let saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved).toHaveLength(1);
    expect(saved[0].paneId).toBe('%15');
    expect(saved[0].target.paneId).toBe('%15');
    expect(saved[0].reminderSeen).toBe(false);

    // Dismissing keeps reminder hidden even if another pane later triggers WORKTREE, while keeping latest paneId
    row.querySelector('.preview-window-dismiss').click();
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    panel.addPreview({
      ...worktreeBase,
      paneId: '%18',
      target: { ...notice.target, paneId: '%18' },
    });
    expect(row.querySelector('.preview-window-notice')).toBeNull();
    saved = JSON.parse(win.localStorage.getItem('anymux_document_notifications_v1'));
    expect(saved[0].paneId).toBe('%18');
    expect(saved[0].target.paneId).toBe('%18');
    expect(saved[0].reminderSeen).toBe(true);
  });
});

describe('notification viewport layout', () => {
  it('restores Git preview notices with their exact commit and local read state', async () => {
    dom = new JSDOM('<button class="workspace-notification">通知</button>', { url: 'https://panel.example/', runScripts: 'outside-only' });
    const win = dom.window;
    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})) };
    win.Blocks = { openGitNotice: vi.fn() };
    win.eval(source);
    win.NotificationPanel.addPreview({ id: 'git-local-abcd', type: 'git', path: '/repo', commit: 'abcd1234', serverId: 'local', target: { instanceId: 'test:1', windowId: '@5' }, message: '已打开提交预览：abcd1234' });
    win.eval(source);
    await win.NotificationPanel.refresh();
    win.NotificationPanel._markReadByWindow('', 0);
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    win.NotificationPanel.render();
    win.document.querySelector('.notification-item').click();
    expect(win.Blocks.openGitNotice).toHaveBeenCalledWith(expect.objectContaining({ commit: 'abcd1234' }));
    expect(win.api.post).not.toHaveBeenCalled();
    win.NotificationPanel.previewViewed({ type: 'git', path: '/repo', commit: 'abcd1234', contextKey: ['local', 'test:1', '@5'].join('\0') });
    win.eval(source);
    expect(win.NotificationPanel.unreadCount()).toBe(0);
  });

  it('does not acknowledge document tabs just because a same-named terminal window is visited', () => {
    dom = new JSDOM('<button class="workspace-notification">通知</button>', { url: 'https://panel.example/', runScripts: 'outside-only' });
    const win = dom.window;
    win.Api = { activeServerId: () => 'local' };
    win.api = { post: vi.fn(async () => ({})) };
    win.eval(source);
    win.NotificationPanel.addDocument({ id: 'remote-doc', path: '/remote/new.md', session: 'work', windowIndex: 0, serverId: 'remote' });
    win.NotificationPanel._markReadByWindow('work', 0);
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    expect(win.api.post).not.toHaveBeenCalled();
  });

  it('keeps document notices across server refreshes and reloads, and opens their original target', async () => {
    dom = new JSDOM('<button class="workspace-notification">通知</button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})) };
    win.eval(source);
    const open = vi.fn();
    win.NotificationPanel.addDocument({ id: 'doc-local-5', path: '/w/new.md', message: '文档已加入所属窗口',
      serverId: 'local', windowId: '@5', paneId: '%7', timestamp: Date.now() }, open);
    win.NotificationPanel.addDocument({ id: 'doc-local-5', path: '/w/new.md', message: '文档已加入所属窗口' }, open);
    await win.NotificationPanel.refresh();
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    win.NotificationPanel.render();
    expect(win.document.querySelectorAll('.notification-item')).toHaveLength(1);
    expect(win.document.querySelector('.notification-item-command').textContent).toContain('new.md');
    win.document.querySelector('.notification-item').click();
    expect(open).toHaveBeenCalledOnce();
    expect(win.api.post).not.toHaveBeenCalled();
    win.eval(source);
    expect(win.NotificationPanel.unreadCount()).toBe(0);
    win.NotificationPanel.render();
    expect(win.document.querySelector('.notification-item-command').textContent).toContain('new.md');
  });

  it('anchors delegated desktop clicks to the actual toolbar and keeps clear-all clickable after rerender', async () => {
    dom = new JSDOM('<button class="notification-bell" hidden></button><button class="workspace-notification" data-action="notifications">通知</button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    const bell = win.document.querySelector('.workspace-notification');
    bell.getBoundingClientRect = () => ({ left: 980, right: 1008, top: 8, bottom: 36, width: 28, height: 28 });
    win.api = { post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
    win.eval(source);
    win.NotificationPanel.handleServerPush([{ id: 'n1', session: 'work', windowIndex: 1, timestamp: Date.now() }]);
    win.NotificationPanel.render({ currentTarget: win.document, stopPropagation: vi.fn() }, bell);
    const panel = win.document.getElementById('notification-panel');
    expect(panel.style.top).toBe('40px');
    expect(parseFloat(panel.style.left) + 360).toBeLessThanOrEqual(win.innerWidth - 12);
    await new Promise(resolve => win.setTimeout(resolve, 15));
    panel.querySelector('.notification-clear-btn').click();
    expect(win.api.delete).toHaveBeenCalledExactlyOnceWith('/api/notifications');
    expect(win.NotificationPanel.unreadCount()).toBe(0);
    expect(panel.isConnected).toBe(true);
    expect(panel.textContent).toContain('暂无通知');
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(panel.isConnected).toBe(false);
    expect(bell.getAttribute('aria-expanded')).toBe('false');
    expect(win.document.activeElement).toBe(bell);
  });

  it('uses a visible modern bell for shortcut opens and closes listeners on a rapid toggle', async () => {
    dom = new JSDOM('<button class="notification-bell" hidden></button><button class="workspace-notification"></button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    const bell = win.document.querySelector('.workspace-notification');
    bell.getClientRects = () => [{}];
    bell.getBoundingClientRect = () => ({ left: 900, top: 8, bottom: 36 });
    win.eval(source);
    win.NotificationPanel.render();
    expect(win.document.getElementById('notification-panel').style.top).toBe('40px');
    win.NotificationPanel.render();
    await new Promise(resolve => win.setTimeout(resolve, 15));
    expect(win.document.getElementById('notification-panel')).toBeNull();
    expect(() => win.document.body.click()).not.toThrow();
  });

  it.each([
    { width: 844, mobile: true, sheet: true },
    { width: 844, mobile: false, sheet: false },
    { width: 375, mobile: undefined, sheet: true },
    { width: 1024, mobile: undefined, sheet: false },
  ])('uses the shared viewport decision at $width px (MobileUI=$mobile)', ({ width, mobile, sheet }) => {
    dom = new JSDOM('<div id="sidebar" hidden><button class="notification-bell"></button></div><button id="visible-bell" class="notification-bell"></button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    win.innerWidth = width;
    if (mobile !== undefined) win.MobileUI = { isMobile: vi.fn(() => mobile) };
    const hiddenBell = win.document.querySelector('#sidebar .notification-bell');
    hiddenBell.getBoundingClientRect = vi.fn(() => ({ left: 0, bottom: 0 }));
    const visibleBell = win.document.getElementById('visible-bell');
    visibleBell.getBoundingClientRect = vi.fn(() => ({ left: 120, bottom: 60 }));
    win.eval(source);
    const stopPropagation = vi.fn();
    win.NotificationPanel.render({ currentTarget: visibleBell, stopPropagation });

    const panel = win.document.getElementById('notification-panel');
    expect(panel.classList.contains('notification-mobile-sheet')).toBe(sheet);
    expect(Boolean(win.document.getElementById('notification-sheet-overlay'))).toBe(sheet);
    expect(hiddenBell.getBoundingClientRect).not.toHaveBeenCalled();
    expect(stopPropagation).toHaveBeenCalledOnce();
    if (mobile !== undefined) expect(win.MobileUI.isMobile).toHaveBeenCalledOnce();
    if (!sheet) {
      expect(panel.style.top).toBe('64px');
      expect(panel.style.left).toBe('120px');
      expect(visibleBell.getBoundingClientRect).toHaveBeenCalledOnce();
    }
    const icon = panel.querySelector('.notification-panel-title svg');
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.getAttribute('stroke')).toBe('currentColor');
    expect(panel.textContent).not.toContain('🔔');
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-label')).toBe('通知');
    if (sheet) {
      expect(panel.getAttribute('aria-modal')).toBe('true');
      win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
      expect(win.document.getElementById('notification-panel')).toBeNull();
      expect(visibleBell.getAttribute('aria-expanded')).toBe('false');
    }
  });

  it('formats pane targets without leaking %ID, localizes window fallback, disables clear when empty, preserves focused reply drafts, and caps history at 200', async () => {
    dom = new JSDOM('<button id="bell" class="workspace-notification">通知</button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    win.Api = { activeServerId: () => 'local', nodeUrl: (_id, p) => p };
    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
    const toast = vi.fn();
    win.AppShell = {
      toast,
      workspace: () => ({
        instanceId: '1:1',
        sessions: [{
          id: '$1', name: 'work',
          windows: [{
            id: '@1', index: 0, name: 'dev',
            panes: [{ id: '%12', index: 2, label: '自更新', command: '/usr/local/bin/claude' }],
          }],
        }],
      }),
    };
    win.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    win.eval(source);

    // Empty state disables clear-all
    const bell = win.document.getElementById('bell');
    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    expect(win.document.querySelector('.notification-clear-btn').disabled).toBe(true);
    win.NotificationPanel.close();

    // Push waiting-attention notice + nameless window notice
    win.NotificationPanel.handleServerPush([
      { id: 'n-attn', type: 'agent-event', state: 'waiting_attention', source: 'claude', session: 'work', windowIndex: 0, windowName: 'dev', paneId: '%12', reason: 'Allow bash?', timestamp: Date.now(), read: false },
      { id: 'n-plain', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 3, timestamp: Date.now() - 1000, read: false },
    ]);
    win.NotificationPanel.render({ stopPropagation() {} }, bell);

    const panel = win.document.getElementById('notification-panel');
    expect(panel.querySelector('.notification-clear-btn').disabled).toBe(false);
    const targetText = panel.querySelector('.notification-needs-you-target').textContent;
    expect(targetText).toBe('dev · [自更新] 2:claude');
    expect(targetText).not.toContain('%12');

    const input = panel.querySelector('.notification-reply-input');
    expect(input.placeholder).toBe('输入回复…');
    expect(input.getAttribute('aria-label')).not.toContain('%12');
    expect(panel.textContent).toContain('窗口 3');
    expect(panel.textContent).not.toContain('window 3');

    // Focusing reply input defers background rerenders so drafts & focus stay intact
    input.focus();
    input.value = 'still typing';
    win.NotificationPanel.handleServerPush([
      { id: 'n-extra', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 4, timestamp: Date.now(), read: false },
    ]);
    expect(win.document.activeElement).toBe(input);
    expect(panel.querySelector('.notification-reply-input')).toBe(input);
    expect(input.value).toBe('still typing');

    // Blur flushes deferred rerender while preserving draft text
    input.blur();
    const rerenderedInput = panel.querySelector('.notification-reply-input');
    expect(rerenderedInput).not.toBe(input);
    expect(rerenderedInput.value).toBe('still typing');
    expect(panel.textContent).toContain('窗口 4');

    // Reply toast formats human label instead of %12
    panel.querySelector('.notification-reply-form').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(toast).toHaveBeenCalledWith('已填入 [自更新] 2:claude，请在终端按回车发送');

    // Push >200 notifications -> capped at 200
    const batch = Array.from({ length: 240 }, (_, i) => ({
      id: 'bulk-' + i, session: 'work', windowIndex: 0, timestamp: Date.now() + i, read: false,
    }));
    win.NotificationPanel.handleServerPush(batch);
    expect(win.NotificationPanel.unreadCount()).toBeLessThanOrEqual(200);
  });

  it('right-aligns desktop panel to bellRect.right so it drops down-left without overlapping an open right dock', () => {
    dom = new JSDOM('<button id="bell" class="workspace-notification">通知</button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
    const bell = win.document.getElementById('bell');
    // Bell at right edge of main topbar when a 540px right dock occupies 900..1440
    bell.getBoundingClientRect = () => ({ left: 856, right: 884, top: 8, bottom: 36, width: 28, height: 28 });
    win.eval(source);

    // Stub panel offsetWidth via HTMLElement prototype so layout width is measured as 320px
    const origOffsetWidth = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'offsetWidth');
    Object.defineProperty(win.HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() { return this.id === 'notification-panel' ? 320 : 0; },
    });
    try {
      win.NotificationPanel.render({ stopPropagation() {} }, bell);
      const panel = win.document.getElementById('notification-panel');
      expect(panel.style.left).toBe('564px');
      expect(parseFloat(panel.style.left) + 320).toBe(884);
      expect(panel.style.right).toBe('auto');

      // Ultra-narrow left viewport clamps cleanly at 8px instead of going negative
      win.NotificationPanel.close();
      bell.getBoundingClientRect = () => ({ left: 260, right: 288, top: 8, bottom: 36, width: 28, height: 28 });
      win.NotificationPanel.render({ stopPropagation() {} }, bell);
      expect(win.document.getElementById('notification-panel').style.left).toBe('8px');
    } finally {
      if (origOffsetWidth) Object.defineProperty(win.HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
    }
  });

  it('uses Workbench.currentContext to suppress active-pane duplicates, passes paneId on click, confirms clear-all, shows unread count in pill, and locks reply while sending', async () => {
    dom = new JSDOM('<button id="bell" class="workspace-notification">通知<span class="notification-badge"></span></button><button id="ms-needs-you-pill" hidden><span class="needs-you-label"></span></button>', {
      url: 'https://panel.example/', runScripts: 'outside-only',
    });
    const win = dom.window;
    const navSpy = vi.fn();
    const selectPaneSpy = vi.fn();
    win.navigate = navSpy;
    win.Api = { activeServerId: () => 'local', nodeUrl: (_id, p) => p };
    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
    win.AppShell = {
      toast: vi.fn(),
      workspace: () => ({
        instanceId: '1:1',
        sessions: [{
          id: '$1', name: 'work',
          windows: [{
            id: '@1', index: 0, name: 'dev',
            panes: [
              { id: '%1', index: 0, command: 'claude' },
              { id: '%2', index: 1, command: 'codex' },
            ],
          }],
        }],
      }),
    };
    // Active pane is %1 via Workbench.currentContext()
    win.Workbench = {
      currentContext: () => ({ serverId: 'local', windowId: '@1', paneId: '%1' }),
      selectPane: selectPaneSpy,
    };
    const nativeNotifSpy = vi.fn();
    win.Notification = Object.assign(nativeNotifSpy, { permission: 'granted' });
    let resolveFetch;
    win.fetch = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    win.eval(source);

    // 1. Push notice for currently active pane %1 -> suppressed (auto-marked read, no native notification)
    win.NotificationPanel.handleServerPush([
      { id: 'active-1', type: 'agent-event', state: 'agent_stopped', session: 'work', windowIndex: 0, paneId: '%1', timestamp: Date.now(), read: false },
    ]);
    expect(nativeNotifSpy).not.toHaveBeenCalled();
    expect(win.NotificationPanel.unreadCount()).toBe(0);

    // 2. Push waiting attention on %2 + unread agent notice + unread document notice -> pill keeps unread doc count visible
    win.NotificationPanel.handleServerPush([
      { id: 'wait-2', type: 'agent-event', state: 'waiting_attention', source: 'codex', session: 'work', windowIndex: 0, windowName: 'dev', paneId: '%2', reason: 'Approve?', timestamp: Date.now(), read: false },
      { id: 'agent-2', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 0, windowName: 'dev', paneId: '%2', timestamp: Date.now() + 1, read: false },
      { id: 'doc-1', type: 'document', path: 'docs/plan.md', title: '新文档', message: 'plan.md', session: 'work', windowIndex: 0, paneId: '%2', timestamp: Date.now() + 2, read: false },
    ]);
    const pill = win.document.getElementById('ms-needs-you-pill');
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('待处理 1');
    expect(pill.textContent).toContain('未读 1');

    // 3. Clicking an agent notification row passes exact paneId to navigate & Workbench.selectPane
    const bell = win.document.getElementById('bell');
    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    const item = win.document.querySelector('.notification-item[data-notif-id="agent-2"]');
    expect(item.dataset.paneId).toBe('%2');
    item.click();
    expect(selectPaneSpy).toHaveBeenCalledWith('%2');
    expect(navSpy).toHaveBeenCalledWith('terminal', expect.objectContaining({
      currentSession: 'work', currentWindow: 0, currentPane: '%2',
    }));

    // 4. "全部清除" confirms via showConfirm; aborting preserves items, confirming clears them
    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    win.showConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    win.document.querySelector('.notification-clear-btn').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(win.showConfirm).toHaveBeenCalledTimes(1);
    expect(win.NotificationPanel.unreadCount()).toBeGreaterThan(0);

    // 5. Inline reply disables input & submit button in flight, preserves draft on error, and closes panel on success
    const form = win.document.querySelector('.notification-reply-form');
    const replyInput = form.querySelector('.notification-reply-input');
    const replyBtn = form.querySelector('.notification-reply-btn');
    replyInput.value = 'approve now';
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    expect(replyInput.disabled).toBe(true);
    expect(replyBtn.disabled).toBe(true);

    // Simulate failure -> re-enables and preserves draft
    resolveFetch({ ok: false, json: async () => ({ success: false, error: 'timeout' }) });
    await new Promise((r) => setTimeout(r, 0));
    expect(replyInput.disabled).toBe(false);
    expect(replyBtn.disabled).toBe(false);
    expect(replyInput.value).toBe('approve now');

    // Retry and succeed -> closes panel cleanly
    win.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(win.document.getElementById('notification-panel')).toBeNull();

    // Confirming clear-all actually clears
    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    win.document.querySelector('.notification-clear-btn').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(win.showConfirm).toHaveBeenCalledTimes(2);
    expect(win.NotificationPanel.unreadCount()).toBe(0);
  });

  it('captures Escape before terminal handlers, falls back from zero-rect anchors, and closes on hashchange', () => {
    const dom = new JSDOM(
      '<!doctype html><body><textarea class="xterm-helper-textarea"></textarea><button id="hidden-bell" data-action="notifications"></button><button id="visible-bell" class="workspace-notification" data-action="notifications"></button></body>',
      { url: 'http://127.0.0.1:7681/#/terminal/local/%240/%400', runScripts: 'dangerously' },
    );
    const win = dom.window;
    Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
    const hiddenBell = win.document.getElementById('hidden-bell');
    const visibleBell = win.document.getElementById('visible-bell');
    hiddenBell.getBoundingClientRect = () => ({ top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 });
    hiddenBell.getClientRects = () => [];
    visibleBell.getBoundingClientRect = () => ({ top: 8, right: 1426, bottom: 36, left: 1398, width: 28, height: 28 });
    visibleBell.getClientRects = () => [{}];

    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
    win.Api = win.api;
    win.eval(source);

    const xtermInput = win.document.querySelector('.xterm-helper-textarea');
    xtermInput.focus();
    const xtermSawEscape = vi.fn();
    xtermInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') xtermSawEscape(); });

    // Opening with zero-rect hidden anchor falls back to visible bell right-alignment
    win.NotificationPanel.render({ stopPropagation() {} }, hiddenBell);
    const panel = win.document.getElementById('notification-panel');
    expect(panel).not.toBeNull();
    expect(parseFloat(panel.style.left)).toBeGreaterThan(900);
    expect(win.document.activeElement).toBe(panel);

    // Escape closes panel in capture phase before xterm can swallow it
    const escEvent = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    xtermInput.dispatchEvent(escEvent);
    expect(win.document.getElementById('notification-panel')).toBeNull();
    expect(escEvent.defaultPrevented).toBe(true);
    expect(xtermSawEscape).not.toHaveBeenCalled();

    // Hash navigation closes open panel
    win.NotificationPanel.render({ stopPropagation() {} }, visibleBell);
    expect(win.document.getElementById('notification-panel')).not.toBeNull();
    win.dispatchEvent(new win.HashChangeEvent('hashchange'));
    expect(win.document.getElementById('notification-panel')).toBeNull();
  });

  it('routes NotificationPanel.openNativeTarget to exact (serverId, sessionId, windowId, paneId) and marks notice read', async () => {
    const dom = new JSDOM('<!doctype html><body><span class="notification-bell-count"></span></body>', {
      url: 'http://127.0.0.1:7681/#/terminal/local/%240/%400',
      runScripts: 'dangerously',
    });
    const win = dom.window;
    win.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({ success: true })), delete: vi.fn(async () => ({})) };
    win.Api = { activeServerId: () => 'local', nodeUrl: (sid, p) => (sid === 'local' ? p : `/n/${sid}${p}`), post: win.api.post };
    win.Router = { go: vi.fn(), terminalHash: (s, sess, w, p) => `#/terminal/${s}/${sess}/${w}/${p}` };
    win.Workbench = { selectPane: vi.fn() };
    win.AppShell = {
      workspace: vi.fn((sid) => (sid === 'gpu-2' ? {
        sessions: [{
          id: '$4',
          name: 'train',
          windows: [{ id: '@12', index: 3, name: 'eval', panes: [{ id: '%42' }] }],
        }],
      } : null)),
    };
    win.eval(source);

    win.NotificationPanel.handleServerPush([{
      id: 'n-remote-42',
      serverId: 'gpu-2',
      session: 'train',
      sessionId: '$4',
      windowIndex: 3,
      windowId: '@12',
      paneId: '%42',
      command: 'eval done',
    }]);
    expect(win.NotificationPanel.unreadCount()).toBe(1);

    const routed = await win.NotificationPanel.openNativeTarget({
      id: 'n-remote-42',
      serverId: 'gpu-2',
      session: 'train',
      sessionId: '$4',
      windowIndex: '3',
      windowId: '@12',
      paneId: '%42',
    });
    expect(routed).toBe(true);
    expect(win.Router.go).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'gpu-2', sessionId: '$4', windowId: '@12', paneId: '%42' },
    });
    expect(win.Workbench.selectPane).toHaveBeenCalledWith('%42');
    expect(win.NotificationPanel.unreadCount()).toBe(0);

    // Resolves omitted sessionId/windowId via MsApp.refreshWorkspace fallback
    win.Router.go.mockClear();
    win.AppShell.workspace = vi.fn(() => null);
    win.MsApp = {
      refreshWorkspace: vi.fn(async () => ({
        sessions: [{
          id: '$9',
          name: 'ops',
          windows: [{ id: '@19', index: 2, name: 'deploy', panes: [{ id: '%77' }] }],
        }],
      })),
    };
    const routed2 = await win.NotificationPanel.openNativeTarget({
      serverId: 'srv-ops',
      session: 'ops',
      windowIndex: '2',
    });
    expect(routed2).toBe(true);
    expect(win.MsApp.refreshWorkspace).toHaveBeenCalledWith('srv-ops', { shared: true });
    expect(win.Router.go).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'srv-ops', sessionId: '$9', windowId: '@19' },
    });
    dom.window.close();
  });
});

describe('notification real-time auto-clear & multi-server sync', () => {
  function bootPanelWithAgentStatus() {
    dom = new JSDOM(
      '<!doctype html><body>'
      + '<button id="ms-needs-you-pill" hidden></button>'
      + '<button id="bell" class="workspace-notification" data-action="notifications">通知<span class="notification-bell-count" style="display:none">0</span></button>'
      + '</body>',
      { url: 'https://panel.example/', runScripts: 'outside-only' },
    );
    const win = dom.window;
    let activeServer = 'local';
    const workspaces = {
      local: {
        instanceId: '100:1700000000',
        complete: true,
        sessions: [{
          id: '$1', name: 'work',
          windows: [{
            id: '@1', index: 0, name: 'dev',
            panes: [
              { id: '%5', index: 0, command: 'claude' },
              { id: '%6', index: 1, command: 'codex' },
            ],
          }],
        }],
      },
      'gpu-2': {
        instanceId: '200:1700000000',
        complete: true,
        sessions: [{
          id: '$2', name: 'train',
          windows: [{
            id: '@2', index: 0, name: 'eval',
            panes: [{ id: '%5', index: 0, command: 'codex' }],
          }],
        }],
      },
    };
    win.Api = {
      activeServerId: () => activeServer,
      nodeUrl: (sid, p) => (sid && sid !== 'local' ? `/n/${sid}${p}` : p),
      post: vi.fn(async () => ({ success: true })),
    };
    win.api = {
      get: vi.fn(async () => ({ success: true, data: [] })),
      post: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true })),
    };
    win.AppShell = {
      render: vi.fn(),
      toast: vi.fn(),
      workspace: (sid) => workspaces[sid || activeServer] || null,
    };
    win.eval(readFileSync('plugins/ui/client/js/agent-status.js', 'utf8'));
    win.eval(source);
    return {
      win,
      workspaces,
      setActiveServer: (sid) => { activeServer = sid; },
      bell: win.document.getElementById('bell'),
      pill: win.document.getElementById('ms-needs-you-pill'),
      badge: win.document.querySelector('.notification-bell-count'),
    };
  }

  it('removes items from open panel, badge, and pill immediately on WS remove push without touching preview docs', () => {
    const { win, bell, pill, badge } = bootPanelWithAgentStatus();
    win.NotificationPanel.addDocument({
      id: 'doc-keep',
      type: 'document',
      path: '/repo/spec.md',
      serverId: 'local',
      session: 'work',
      windowIndex: 0,
      target: { serverId: 'local', instanceId: '100:1700000000', windowId: '@1' },
      timestamp: Date.now() - 10,
    });
    win.NotificationPanel.handleServerPush([
      { id: 'n-perm-5', type: 'agent-event', state: 'waiting_attention', source: 'claude', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%5', reason: 'Approve?', timestamp: Date.now(), read: false },
      { id: 'n-done-6', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%6', timestamp: Date.now() - 1, read: false },
    ]);

    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = win.document.getElementById('notification-panel');
    expect(badge.textContent).toBe('3');
    expect(pill.hidden).toBe(false);
    expect(panel.querySelector('[data-notif-id="n-perm-5"]')).not.toBeNull();
    expect(panel.querySelector('[data-notif-id="n-done-6"]')).not.toBeNull();

    // Focus reply input on n-perm-5, then server pushes removal of n-perm-5 (resolved in another terminal)
    const replyInput = panel.querySelector('.notification-reply-input');
    replyInput.focus();
    win.NotificationPanel.handleServerPush({ action: 'remove', ids: ['n-perm-5'], paneIds: ['%5'], reason: 'working' });

    // Panel updates immediately even though its reply input was focused (that prompt is gone!)
    expect(panel.querySelector('[data-notif-id="n-perm-5"]')).toBeNull();
    expect(panel.querySelector('[data-notif-id="n-done-6"]')).not.toBeNull();
    expect(panel.querySelector('[data-notif-id="doc-keep"]')).not.toBeNull();
    expect(badge.textContent).toBe('2');
    expect(pill.hidden).toBe(true);

    // Server clears remaining server notifications -> doc preview still stays intact
    win.NotificationPanel.handleServerPush({ action: 'clear', serverId: 'local' });
    expect(panel.querySelector('[data-notif-id="n-done-6"]')).toBeNull();
    expect(panel.querySelector('[data-notif-id="doc-keep"]')).not.toBeNull();
    expect(badge.textContent).toBe('1');
  });

  it('hides pill and updates open panel when an ephemeral attention pane resolves (1 -> 0) and when persisted done/failed/blocking notices resolve via AgentStatus', () => {
    const { win, bell, pill, badge } = bootPanelWithAgentStatus();

    // 1. Ephemeral-only attention pane (_notifications is empty)
    win.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '100:1700000000',
      panes: {
        '%5': { paneId: '%5', agentType: 'claude', status: 'permission', interactiveKind: 'plan', label: 'Review plan', updatedAt: Date.now() },
      },
      windows: { '@1': { windowId: '@1', status: 'permission', agentCount: 1, unread: true } },
      sessions: { '$1': { sessionId: '$1', status: 'permission', agentCount: 1, unread: true } },
    });
    win.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = win.document.getElementById('notification-panel');
    expect(pill.hidden).toBe(false);
    expect(panel.querySelectorAll('.notification-needs-you-item')).toHaveLength(1);

    // Resolves to monitoring (0 attention panes left) -> pill MUST hide and open panel MUST show empty state!
    win.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '100:1700000000',
      panes: {
        '%5': { paneId: '%5', agentType: 'claude', status: 'monitoring', label: 'Watching build', updatedAt: Date.now() + 1000 },
      },
      windows: { '@1': { windowId: '@1', status: 'monitoring', agentCount: 1, unread: false } },
      sessions: { '$1': { sessionId: '$1', status: 'monitoring', agentCount: 1, unread: false } },
    });
    expect(pill.hidden).toBe(true);
    expect(panel.querySelector('.notification-empty')).not.toBeNull();

    // 2. Persisted done notice clears immediately when AgentStatus flips unread -> false (acked elsewhere)
    win.NotificationPanel.handleServerPush([
      { id: 'n-done-6', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%6', timestamp: Date.now(), read: false },
    ]);
    expect(badge.textContent).toBe('1');
    win.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '100:1700000000',
      panes: {
        '%6': { paneId: '%6', agentType: 'codex', status: 'done', unread: false, updatedAt: Date.now() + 1000 },
      },
      windows: { '@1': { windowId: '@1', status: 'done', agentCount: 1, unread: false } },
      sessions: { '$1': { sessionId: '$1', status: 'done', agentCount: 1, unread: false } },
    });
    expect(win.NotificationPanel.unreadCount()).toBe(0);
    expect(badge.style.display).toBe('none');
    expect(panel.querySelector('[data-notif-id="n-done-6"]')).toBeNull();
  });

  it('isolates multi-server notifications sharing paneId %5 and falls back to remote /dismiss when remote node does not push WS remove', async () => {
    vi.useFakeTimers();
    const { win, badge } = bootPanelWithAgentStatus();

    win.NotificationPanel.handleServerPush([
      { id: 'local-5', serverId: 'local', type: 'agent-event', state: 'waiting_attention', source: 'claude', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%5', reason: 'Local prompt', timestamp: Date.now(), read: false },
      { id: 'gpu-5', serverId: 'gpu-2', type: 'agent-event', state: 'waiting_attention', source: 'codex', session: 'train', windowIndex: 0, windowId: '@2', paneId: '%5', reason: 'Remote prompt', timestamp: Date.now(), read: false },
    ]);
    expect(badge.textContent).toBe('2');

    // Remote gpu-2 %5 transitions to working -> ONLY gpu-5 is removed; local-5 stays untouched!
    win.AgentStatus.setSnapshot('gpu-2', {
      hasAgents: true,
      serverInstance: '200:1700000000',
      panes: { '%5': { paneId: '%5', agentType: 'codex', status: 'working', updatedAt: Date.now() } },
      windows: { '@2': { windowId: '@2', status: 'working', agentCount: 1, unread: false } },
      sessions: { '$2': { sessionId: '$2', status: 'working', agentCount: 1, unread: false } },
    });
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    expect(win.NotificationPanel.needsYou().map((n) => n.id)).toEqual(['local-5']);

    // If no WS removal arrives from gpu-2 within 150ms, fallback sync posts to /n/gpu-2/api/notifications/dismiss
    await vi.advanceTimersByTimeAsync(200);
    expect(win.Api.post).toHaveBeenCalledWith('/n/gpu-2/api/notifications/dismiss', { ids: ['gpu-5'] });

    // If server DOES push WS remove within 150ms, fallback timer is cancelled (no redundant HTTP call)
    win.Api.post.mockClear();
    win.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '100:1700000000',
      panes: { '%5': { paneId: '%5', agentType: 'claude', status: 'working', updatedAt: Date.now() } },
      windows: { '@1': { windowId: '@1', status: 'working', agentCount: 1, unread: false } },
      sessions: { '$1': { sessionId: '$1', status: 'working', agentCount: 1, unread: false } },
    });
    win.NotificationPanel.handleServerPush({ action: 'remove', ids: ['local-5'], paneIds: ['%5'] });
    await vi.advanceTimersByTimeAsync(200);
    expect(win.Api.post).not.toHaveBeenCalled();
    expect(win.NotificationPanel.unreadCount()).toBe(0);
  });

  it('preserves active live permission notice on window switch while clearing completed sibling pane notice', () => {
    const { win } = bootPanelWithAgentStatus();
    win.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '100:1700000000',
      panes: {
        '%5': { paneId: '%5', agentType: 'claude', status: 'permission', interactiveKind: 'approval', updatedAt: Date.now() },
        '%6': { paneId: '%6', agentType: 'codex', status: 'done', unread: true, updatedAt: Date.now() },
      },
      windows: { '@1': { windowId: '@1', status: 'permission', agentCount: 2, unread: true } },
      sessions: { '$1': { sessionId: '$1', status: 'permission', agentCount: 2, unread: true } },
    });
    win.NotificationPanel.handleServerPush([
      { id: 'n-perm-5', serverId: 'local', type: 'agent-event', state: 'waiting_attention', source: 'claude', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%5', timestamp: Date.now(), read: false },
      { id: 'n-done-6', serverId: 'local', type: 'agent-event', state: 'agent_stopped', source: 'codex', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%6', timestamp: Date.now(), read: false },
    ]);

    win.NotificationPanel._markReadByWindow('work', 0);
    expect(win.NotificationPanel.unreadCount()).toBe(1);
    expect(win.NotificationPanel.needsYou().map((n) => n.id)).toEqual(['n-perm-5']);
  });
});
