import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createWorkbench } from '../../plugins/workbench/client/index.js';

const remote = { instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' };
function fixture({ copiedTab, legacyTab, locks } = {}) {
  const dom = new JSDOM('<main id="host"></main><nav class="mobile-dock"></nav>', { url: 'https://panel.test' });
  const win = dom.window; const sessions = [];
  if (copiedTab) win.sessionStorage.setItem(legacyTab ? 'twp_native_tab' : 'anymux_native_tab', copiedTab);
  if (locks) Object.defineProperty(win.navigator, 'locks', { value: locks });
  win.Api = { nodeUrl: (server, path) => '/n/' + server + path, workspaceUrl: (server, path) => '/n/' + server + '/api/workspace' + path,
    get: vi.fn(async () => ({ available: true, protocol: 1 })), post: vi.fn(async (_url, body) => ({ ...remote, requestId: body.requestId })), del: vi.fn() };
  win.Router = { go: vi.fn() }; win.MobileUI = { isMobile: () => false };
  class Session {
    constructor(global, options) {
      this.options = options; this.target = options.target; this.status = 'live';
      this.context = { ...options.target, paneId: '%1' };
      this.term = { options: { fontSize: 14 }, textarea: global.document.createElement('textarea'), getSelection: () => '' };
      this.term.textarea.className = 'xterm-helper-textarea'; options.container.append(this.term.textarea);
      this.ready = Promise.resolve(); sessions.push(this);
    }
    requestContext() { return Promise.resolve(this.context); }
    requestResync = vi.fn(() => true);
    getPaneMeta = vi.fn(() => ({ cwd: '/srv/repo' }));
    fit() {} setVisible() {} send = vi.fn(() => true); paste = vi.fn(() => true);
    focus() { this.term.textarea.focus(); } dispose() { this.disposed = true; } refresh() {} setFontSize() {} copy() {}
    invalidate() { this.status = 'invalid'; this.options.onState({ status: 'invalid' }); }
  }
  const api = createWorkbench(win, { storageScope: 'test', Session });
  return { win, api, sessions, host: win.document.getElementById('host'), close() { api.unmount(); win.close(); } };
}

describe('native workbench UI', () => {
  it.each([false, true])('can collapse the prominent pause card without reconnecting (mobile=%s)', async mobile => {
    const f = fixture(); f.win.MobileUI.isMobile = () => mobile;
    const view = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0]; session.refresh = vi.fn(); session.status = 'detached';
    session.options.onState({ status: 'detached', message: '会话已被其他端接管，画面已暂停更新。' });
    const notice = f.host.querySelector('.terminal-status-notice');
    expect(notice.querySelector('.terminal-status-card')).not.toBeNull();
    notice.querySelector('.terminal-status-secondary').click();
    expect(notice.classList.contains('is-collapsed')).toBe(true);
    expect(session.refresh).not.toHaveBeenCalled();
    notice.querySelector('.terminal-status-copy strong').click();
    expect(notice.classList.contains('is-collapsed')).toBe(false);
    notice.querySelector('.terminal-status-primary').click();
    expect(session.refresh).toHaveBeenCalledOnce(); f.close();
  });
  it('sends a pasted image to this window\'s machine and pastes into this session only', async () => {
    const f = fixture(); const cleanup = vi.fn();
    f.win.TerminalUpload = { install: vi.fn(() => cleanup) };
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    expect(f.win.TerminalUpload.install).toHaveBeenCalledOnce();
    const options = f.win.TerminalUpload.install.mock.calls[0][1];
    expect(options.serverId()).toBe('dev');
    expect(options.isCurrent()).toBe(true);
    expect(options.paste('C:/u/1_paste.png')).toBe(true);
    expect(session.paste).toHaveBeenCalledWith('C:/u/1_paste.png', undefined, { preserveBracketedPaste: true });
    f.win.PanelSlots = { hasPlugin: (id) => id !== 'upload' };
    expect(options.serverId()).toBeNull();
    f.api.unmount();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(options.isCurrent()).toBe(false);
    f.close();
  });
  it('offers a guarded reconnect action in the persistent detached notice', async () => {
    const f = fixture(); const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0]; session.refresh = vi.fn(); session.status = 'detached';
    session.options.onState({ status: 'detached', message: '会话已被其他端接管，画面已暂停更新。' });
    const notice = f.host.querySelector('.wb-window-message');
    expect(notice.hidden).toBe(false);
    const action = notice.querySelector('button'); expect(action).not.toBeNull();
    action.click(); expect(session.refresh).toHaveBeenCalledOnce();
    f.api.unmount(); action.click(); expect(session.refresh).toHaveBeenCalledOnce(); f.close();
  });
  it.each(['unavailable', 'rejected'])('keeps copied browser tabs on independent clients when Web Locks are %s', async mode => {
    const options = { copiedTab: 'copied-tab', ...(mode === 'rejected' ? { locks: { request: () => Promise.reject(new Error('unavailable')) } } : {}) };
    const first = fixture(options), second = fixture(options);
    for (const f of [first, second]) {
      const view = await f.api.create({ serverId: 'dev', ...remote, clientId: 'shared-client' });
      await f.api.render('dev', view.id, { container: f.host });
    }
    expect(first.sessions[0].target.clientId).not.toBe(second.sessions[0].target.clientId);
    first.close(); second.close();
  });

  it('keeps the id a tab saved before the rename, unless a tab still on the old code holds it', async () => {
    // Web Locks of one browser: names held by other tabs, and what this tab asks for.
    const browser = (held) => ({ requests: [], request(name, _options, callback) {
      this.requests.push(name);
      const lock = held.has(name) ? null : { name };
      if (callback(lock) && lock) held.add(name);
      return Promise.resolve();
    } });
    const tabId = async (f) => {
      const view = await f.api.create({ serverId: 'dev', ...remote, clientId: 'shared-client' });
      await f.api.render('dev', view.id, { container: f.host });
      return f.sessions[0].target.clientId;
    };

    const reloaded = fixture({ copiedTab: 'old-tab', legacyTab: true, locks: browser(new Set()) });
    expect(await tabId(reloaded)).toBe('shared-client-old-tab');
    expect(reloaded.win.navigator.locks.requests).toEqual(['twp_native_old-tab', 'anymux_native_old-tab']);
    expect(reloaded.win.sessionStorage.getItem('anymux_native_tab')).toBe('old-tab');
    expect(reloaded.win.sessionStorage.getItem('twp_native_tab')).toBeNull();
    reloaded.close();

    const copied = fixture({ copiedTab: 'old-tab', legacyTab: true, locks: browser(new Set(['twp_native_old-tab'])) });
    expect(await tabId(copied)).not.toBe('shared-client-old-tab');
    copied.close();
  });

  it('splits the freshly confirmed native window and never writes when focus is unknown', async () => {
    const f = fixture();
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    f.sessions[0].requestContext = async () => {
      f.sessions[0].context = { ...f.sessions[0].context, windowId: '@9', paneId: '%8' };
    };
    await f.api.split('horizontal');
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%409/panes', { paneId: '%8', direction: 'horizontal' });
    f.win.Api.post.mockClear();
    f.sessions[0].requestContext = async () => { throw new Error('native focus unknown'); };
    await expect(f.api.split('vertical')).rejects.toThrow('native focus unknown');
    expect(f.win.Api.post).not.toHaveBeenCalled(); f.close();
  });
  it('omits the disabled keypad and rejects its unavailable upload action', async () => {
    const f = fixture();
    f.win.PanelSlots = { hasPlugin: id => !['keypad', 'upload'].includes(id) };
    f.win.MobileUI.isMobile = () => true;
    f.win.FabDrawer = { mount: () => { throw new Error('disabled keypad must not mount'); } };
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    expect(f.host.querySelector('.fab-tool')).toBeNull();
    expect(f.host.querySelector('.mobile-terminal-keyboard')).not.toBeNull();
    f.close();
  });
  it('does not request native APIs when that server disabled the native backend', async () => {
    const f = fixture(); f.win.PanelSlots = { hasPlugin: id => id !== 'control-terminal' };
    await expect(f.api.create({ serverId: 'dev', ...remote })).rejects.toThrow('原生终端插件');
    expect(f.win.Api.get).not.toHaveBeenCalled(); f.close();
  });
  it('opens any existing window without creating/moving panes and restores the same client on remount', async () => {
    const f = fixture();
    const view = await f.api.create({ serverId: 'dev', ...remote, title: '任务' });
    expect(f.win.Api.post).not.toHaveBeenCalled();
    await f.api.render('dev', view.id, { container: f.host });
    expect(f.host.querySelectorAll('.wb-window-terminal')).toHaveLength(1);
    expect(f.host.querySelector('.wb-pane-header,.wb-separator,.wb-pane-tabs')).toBeNull();
    expect(f.api.currentContext().paneId).toBe('%1');
    const first = f.sessions[0]; const terminal = f.host.querySelector('.wb-window-terminal');
    await f.api.render('dev', view.id, { container: f.host });
    expect(f.sessions).toHaveLength(1); expect(f.host.querySelector('.wb-window-terminal')).toBe(terminal);
    f.api.unmount(); expect(first.disposed).toBe(true);
    await f.api.render('dev', view.id, { container: f.host });
    expect(f.sessions[1].target.clientId).toBe(first.target.clientId);
    f.api.closeView(view.id); expect(f.win.Api.del).not.toHaveBeenCalled(); f.close();
  });
  it('takes tool context only from confirmed native focus and keeps same metadata updates stable', async () => {
    const f = fixture(); const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const read = vi.spyOn(f.win.Storage.prototype, 'getItem');
    const old = f.api.currentContext();
    expect(old).toMatchObject({ ...remote, serverId: 'dev', viewId: view.id });
    expect(read).not.toHaveBeenCalled();
    f.sessions[0].options.onState({ status: 'live' }); expect(f.api.currentContext().key).toBe(old.key);
    f.sessions[0].context = { ...f.sessions[0].target, paneId: '%2' };
    f.sessions[0].options.onContext(f.sessions[0].context);
    expect(f.api.currentContext().paneId).toBe('%2'); expect(f.api.currentContext().key).not.toBe(old.key);
    expect(old.source.paneId).toBe('%1');
    f.sessions[0].status = 'connecting'; f.sessions[0].options.onState({ status: 'connecting' });
    expect(f.api.currentContext()).toMatchObject({ paneId: null, windowId: '@1', viewId: view.id });
    read.mockRestore();
    f.close();
  });
  it('splits the actual remote pane and leaves layout/status rendering to tmux', async () => {
    const f = fixture(); const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host }); await f.api.split('vertical');
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', { paneId: '%1', direction: 'vertical' });
    expect(f.sessions).toHaveLength(1); expect(f.api.get(view.id).windowId).toBe('@1'); f.close();
  });
  it('creates only one window using a persisted idempotency key and does not retry after restore', async () => {
    const f = fixture(); f.win.Api.post.mockRejectedValueOnce(new Error('network lost'));
    const view = await f.api.create({ serverId: 'dev', instanceId: remote.instanceId, sessionId: remote.sessionId });
    expect(view.windowId).toBeNull(); await f.api.render('dev', view.id, { container: f.host });
    expect(f.win.Api.post.mock.calls[0][1].requestId).toBe(f.win.Api.post.mock.calls[1][1].requestId);
    f.api.unmount(); await f.api.render('dev', view.id, { container: f.host });
    expect(f.win.Api.post).toHaveBeenCalledTimes(2); f.close();
  });
  it('keeps native input drawer and iOS keyboard focus exclusive', async () => {
    const f = fixture(); f.win.MobileUI.isMobile = () => true; let drawer;
    f.win.FabDrawer = { mount: (_node, options) => { drawer = options; return { setScene() {}, destroy() {} }; } };
    const view = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', view.id, { container: f.host });
    f.host.querySelector('.fab-tool').click(); drawer.sendKey('\x02');
    expect(f.sessions[0].send).toHaveBeenCalledWith('\x02');
    expect(f.host.querySelector('.fab-drawer-mount').classList.contains('open')).toBe(true);
    f.host.querySelector('.mobile-terminal-keyboard').click();
    expect(f.win.document.activeElement).toBe(f.sessions[0].term.textarea);
    expect(f.host.querySelector('.fab-drawer-mount').classList.contains('open')).toBe(false); f.close();
  });
  it('does not mount after navigation or rebind a missing instance', async () => {
    const f = fixture(); const view = await f.api.create({ serverId: 'dev', ...remote }); let finish;
    f.win.Api.get.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const render = f.api.render('dev', view.id, { container: f.host }); f.api.unmount(); finish({ available: true, protocol: 1 }); await render;
    expect(f.sessions).toHaveLength(0); await f.api.render('dev', view.id, { container: f.host });
    f.api.reconcileWorkspace('dev', { complete: false, instanceId: 'new', sessions: [] }); expect(f.sessions[0].status).toBe('live');
    f.api.reconcileWorkspace('dev', { complete: true, instanceId: 'new', sessions: [] }); expect(f.sessions[0].status).toBe('invalid');
    expect(f.api.get(view.id).windowId).toBe('@1'); expect(f.win.Api.post).not.toHaveBeenCalled(); f.close();
  });  it('does not let a disposed mobile drawer send keys or focus a newer view', async () => {
    const f = fixture(); f.win.MobileUI.isMobile = () => true; const drawers = [];
    f.win.FabDrawer = { mount: (_node, options) => { drawers.push(options); return { setScene() {}, destroy() {} }; } };
    const first = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', first.id, { container: f.host });
    f.host.querySelector('.fab-tool').click();
    const second = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', second.id, { container: f.host });
    drawers[0].sendKey('stale input'); drawers[0].onKeyboard();
    expect(f.sessions[1].send).not.toHaveBeenCalled();
    expect(f.win.document.activeElement).not.toBe(f.sessions[1].term.textarea); f.close();
  });
  it('freshly verifies the native source and discards a reply after its view was left', async () => {
    const f = fixture(); const view = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', view.id, { container: f.host });
    const initial = f.api.currentContext();
    f.sessions[0].requestContext = async () => { f.sessions[0].context = { ...f.sessions[0].context, paneId: '%8' }; f.sessions[0].options.onContext(f.sessions[0].context); return f.sessions[0].context; };
    const fresh = await f.api.focusedContext(); expect(fresh.paneId).toBe('%8'); expect(fresh.focusRequestKey).toBe(initial.key);
    let finish; f.sessions[0].requestContext = () => new Promise((resolve) => { finish = resolve; });
    const pending = f.api.focusedContext(); const rejected = expect(pending).rejects.toThrow('工作台');
    f.api.unmount(); finish({ paneId: '%8' }); await rejected; f.close();
  });
  it('shares the existing desktop and mobile header without a second terminal toolbar or remount', async () => {
    const f = fixture();
    f.win.document.body.insertAdjacentHTML('afterbegin', '<header id="ms-topbar"><div id="ms-top-actions"></div></header><header class="mobile-header" id="ms-native-mobile-header"><div id="ms-mobile-tools" aria-hidden="true"></div></header>');
    const view = await f.api.create({ serverId: 'dev', ...remote }); await f.api.render('dev', view.id, { container: f.host });
    const actions = f.win.document.querySelector('.wb-toolbar-actions'); expect(actions.parentNode.id).toBe('ms-top-actions');
    f.win.MobileUI.isMobile = () => true; f.win.dispatchEvent(new f.win.Event('resize'));
    expect(actions.parentNode.id).toBe('ms-native-mobile-header'); expect(f.host.querySelector('.wb-toolbar').hidden).toBe(true);
    expect(f.sessions).toHaveLength(1); f.api.unmount(); expect(actions.isConnected).toBe(false); f.close();
  });

  it('respawns panes with resync and opens Git preview in sidebar, replace, split-down, and split-right modes', async () => {
    const f = fixture();
    f.win.Api.patch = vi.fn(async () => ({ ok: true }));
    f.win.Api.get = vi.fn(async (url) => {
      if (url.includes('/api/workbench/window-capability')) return { available: true, protocol: 1 };
      if (url.includes('/api/git/status')) return { root: '/srv/my-repo', files: [] };
      return {};
    });
    f.win.BlockHost = { open: vi.fn() };

    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];

    await f.api.respawnPane('%1');
    expect(f.win.Api.post).toHaveBeenCalledWith('/n/dev/api/workspace/panes/%251/respawn', {});
    expect(session.requestResync).toHaveBeenCalledWith('%1', true);

    await f.api.openGitPreview({ paneId: '%1', mode: 'sidebar' });
    expect(f.win.BlockHost.open).toHaveBeenCalledWith('git', { path: '/srv/my-repo' });

    await f.api.openGitPreview({ paneId: '%1', mode: 'replace' });
    expect(f.win.Api.patch).toHaveBeenCalledWith('/n/dev/api/workspace/panes/%251', { kind: 'diff', payload: { path: '/srv/my-repo' } });
    expect(session.requestResync).toHaveBeenCalledWith('%1', false);

    await f.api.openGitPreview({ paneId: '%1', mode: 'split-down' });
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1', direction: 'vertical', kind: 'diff', payload: { path: '/srv/my-repo' },
    });

    await f.api.openGitPreview({ paneId: '%1', mode: 'split-right' });
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1', direction: 'horizontal', kind: 'diff', payload: { path: '/srv/my-repo' },
    });

    f.close();
  });

  it('provides extended mobile quick keys with paste, Git menu shortcut, and visualViewport refit', async () => {
    const f = fixture();
    f.win.MobileUI.isMobile = () => true;
    const vvListeners = {};
    f.win.visualViewport = {
      addEventListener: vi.fn((name, fn) => { vvListeners[name] = fn; }),
      removeEventListener: vi.fn((name, fn) => { if (vvListeners[name] === fn) delete vvListeners[name]; }),
    };
    Object.defineProperty(f.win.navigator, 'clipboard', {
      value: { readText: vi.fn(async () => 'git status') },
      configurable: true,
    });

    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.fit = vi.fn();
    session.focus = vi.fn();

    const quickBtns = [...f.host.querySelectorAll('.mobile-terminal-quick-keys button')].map((b) => b.dataset.wbKey);
    expect(quickBtns).toEqual([
      'esc', 'tab', 'shift-tab', 'ctrl-mod', 'alt-mod', 'shift-mod', 'ctrl', 'ctrl-d', 'ctrl-l',
      'enter', 'up', 'down', 'left', 'right', 'backspace', 'paste',
    ]);

    f.host.querySelector('[data-wb-key="up"]').click();
    expect(session.send).toHaveBeenCalledWith('\x1b[A');

    f.host.querySelector('[data-wb-key="paste"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(session.paste).toHaveBeenCalledWith('git status');

    const menuLabels = [...f.win.document.querySelectorAll('.wb-command-menu .wb-menu-item')].map((b) => b.textContent);
    expect(menuLabels).toContain('打开 Git 预览');
    expect(menuLabels).toContain('上传图片 / 文件');

    // Upload lives inside the expanded tool drawer & command menu (not cluttering the outer quick-key bar)
    expect(f.host.querySelector('.wb-mobile-upload')).toBeNull();
    const fileInput = f.host.querySelector('input[type="file"]');
    expect(fileInput.multiple).toBe(true);
    const fileClickSpy = vi.spyOn(fileInput, 'click');
    const menuUploadBtn = [...f.win.document.querySelectorAll('.wb-command-menu .wb-menu-item')].find((b) => b.textContent === '上传图片 / 文件');
    menuUploadBtn.click();
    expect(fileClickSpy).toHaveBeenCalledOnce();

    // Selecting images delegates to TerminalUpload.submit as 'image', and clipboard paste uploads images too
    const submitSpy = vi.fn(() => true);
    f.win.TerminalUpload = { submit: submitSpy };
    const shot = new f.win.File(['png'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [shot], configurable: true });
    fileInput.dispatchEvent(new f.win.Event('change'));
    expect(submitSpy).toHaveBeenCalledWith(f.host.querySelector('.wb-window-terminal'), [shot], 'image', '%1');

    submitSpy.mockClear();
    Object.defineProperty(f.win.navigator, 'clipboard', {
      value: {
        read: vi.fn(async () => [{
          types: ['image/png'],
          getType: async () => new f.win.Blob(['img'], { type: 'image/png' }),
        }]),
        readText: vi.fn(async () => ''),
      },
      configurable: true,
    });
    f.host.querySelector('[data-wb-key="paste"]').click();
    await vi.waitFor(() => expect(submitSpy).toHaveBeenCalledOnce());
    expect(submitSpy.mock.calls[0][2]).toBe('image');

    vvListeners.resize?.();
    expect(session.fit).toHaveBeenCalled();

    f.api.unmount();
    expect(f.win.visualViewport.removeEventListener).toHaveBeenCalled();
    f.close();
  });

  it('debounces visibilitychange hiding for 10s without evicting warm-cached views', async () => {
    const f = fixture();
    let hidden = false;
    Object.defineProperty(f.win.document, 'hidden', { configurable: true, get: () => hidden });
    const v1 = await f.api.create({ serverId: 'dev', ...remote });
    const v2 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2' });
    await f.api.render('dev', v1.id, { container: f.host });
    f.sessions[0].setParked = vi.fn();
    await f.api.render('dev', v2.id, { container: f.host });
    const session = f.sessions[1];
    session.setVisible = vi.fn();
    session.setParked = vi.fn();

    vi.useFakeTimers();
    try {
      hidden = true;
      f.win.document.dispatchEvent(new f.win.Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(session.setVisible).not.toHaveBeenCalledWith(false);

      // Returning before 10s cancels pending hide.
      hidden = false;
      f.win.document.dispatchEvent(new f.win.Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(15000);
      expect(session.setVisible).not.toHaveBeenCalledWith(false);
      expect(session.setVisible).toHaveBeenCalledWith(true);

      // Staying hidden >= 10s notifies active session.setVisible(false) while keeping warm-cached @1 intact.
      session.setVisible.mockClear();
      hidden = true;
      f.win.document.dispatchEvent(new f.win.Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10000);
      expect(session.setVisible).toHaveBeenCalledWith(false);
      await f.api.render('dev', v1.id, { container: f.host });
      expect(f.sessions).toHaveLength(2);
      expect(f.sessions[0].setParked).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('skips capability HTTP check when AppShell health already reports windowStream, and warm-caches switched windows with LRU eviction', async () => {
    const f = fixture();
    f.win.AppShell = {
      health: (sid) => sid === 'dev' ? { capabilities: { windowStream: { available: true, protocol: 1 } } } : null,
    };
    const addParkedSpy = (s) => { s.setParked = vi.fn(); };
    const v1 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' });
    const v2 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2' });
    // supported() fast path skipped /api/workbench/window-capability
    expect(f.win.Api.get).not.toHaveBeenCalled();

    await f.api.render('dev', v1.id, { container: f.host });
    addParkedSpy(f.sessions[0]);
    expect(f.win.Api.get).not.toHaveBeenCalled();

    // Switch to @2 -> @1 is parked (not disposed!) and stays hidden in place inside DOM container
    await f.api.render('dev', v2.id, { container: f.host });
    addParkedSpy(f.sessions[1]);
    expect(f.sessions[0].setParked).toHaveBeenCalledWith(true);
    expect(f.sessions[0].disposed).not.toBe(true);
    expect(f.sessions).toHaveLength(2);
    const stage1 = f.host.querySelector(`[data-view-id="${v1.id}"]`);
    const stage2 = f.host.querySelector(`[data-view-id="${v2.id}"]`);
    expect(stage1).not.toBeNull();
    expect(stage1.hidden).toBe(true);
    expect(stage1.classList.contains('is-parked')).toBe(true);
    expect(stage2.hidden).toBe(false);

    // Switch back to @1 -> reuses exact same Session & DOM node with 0 new Session constructions!
    await f.api.render('dev', v1.id, { container: f.host });
    expect(f.sessions).toHaveLength(2);
    expect(f.sessions[0].setParked).toHaveBeenLastCalledWith(false);
    expect(f.sessions[1].setParked).toHaveBeenCalledWith(true);
    expect(stage1.hidden).toBe(false);
    expect(stage1.classList.contains('is-parked')).toBe(false);
    expect(stage2.hidden).toBe(true);
    expect(stage2.classList.contains('is-parked')).toBe(true);

    // Closing or unmounting disposes both active and parked views cleanly.
    f.api.closeView(v2.id);
    expect(f.sessions[1].disposed).toBe(true);
    f.api.unmount();
    expect(f.sessions[0].disposed).toBe(true);
    f.close();
  });

  it('renders Orca mobile key rail with Shift+Tab, repeatable arrows, and sticky Ctrl modifier', async () => {
    const f = fixture();
    f.win.MobileUI.isMobile = () => true;
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.stickyCtrl = false;
    session.setStickyModifier = vi.fn((name, armed) => {
      if (name === 'ctrl') {
        session.stickyCtrl = armed;
        session.options.onStickyModifierChange?.({ ctrl: armed });
      }
      return armed;
    });

    const shiftTabBtn = f.host.querySelector('[data-wb-key="shift-tab"]');
    const ctrlBtn = f.host.querySelector('[data-wb-key="ctrl-mod"]');
    const upBtn = f.host.querySelector('[data-wb-key="up"]');
    expect(shiftTabBtn).not.toBeNull();
    expect(ctrlBtn).not.toBeNull();
    expect(upBtn).not.toBeNull();

    shiftTabBtn.click();
    expect(session.send).toHaveBeenCalledWith('\x1b[Z');

    // Toggle sticky Ctrl on, then simulate session disarming it after keystroke
    ctrlBtn.click();
    expect(session.setStickyModifier).toHaveBeenCalledWith('ctrl', true);
    expect(ctrlBtn.classList.contains('is-active')).toBe(true);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');
    session.setStickyModifier('ctrl', false);
    expect(ctrlBtn.classList.contains('is-active')).toBe(false);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('false');

    // Repeatable arrow fires immediately and repeats on hold
    vi.useFakeTimers();
    session.send.mockClear();
    upBtn.dispatchEvent(new f.win.Event('pointerdown', { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(500);
    upBtn.dispatchEvent(new f.win.Event('pointerup', { bubbles: true }));
    expect(session.send.mock.calls.filter(([d]) => d === '\x1b[A').length).toBeGreaterThanOrEqual(3);
    vi.useRealTimers();

    f.api.unmount();
    f.close();
  });

  it('defers selectPane during async open navigation until the target view mounts', async () => {
    const f = fixture();
    const v1 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' });
    const v2 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2' });
    await f.api.render('dev', v1.id, { container: f.host });
    f.sessions[0].selectPane = vi.fn(() => true);
    f.sessions[0].setParked = vi.fn();

    // Simulate Router.go deferring hashchange while selectPane('%2') is called immediately after open(v2.id)
    f.api.open(v2.id);
    expect(f.api.selectPane('%2')).toBe(false);
    expect(f.sessions[0].selectPane).not.toHaveBeenCalled();

    await f.api.render('dev', v2.id, { container: f.host });
    const s2 = f.sessions[1];
    s2.selectPane = vi.fn(() => true);
    s2.options.onContext({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%0', clientId: 'c2' });
    expect(s2.selectPane).toHaveBeenCalledWith('%2');

    f.api.unmount();
    f.close();
  });

  it('prevents Key Rail buttons from stealing IME focus, skips redundant closed-drawer work on focusKeyboard, and avoids reparenting actions on visualViewport resize', async () => {
    const f = fixture();
    f.win.MobileUI.isMobile = () => true;
    const header = f.win.document.createElement('div');
    header.className = 'mobile-header';
    f.win.document.body.append(header);
    const vvListeners = {};
    f.win.visualViewport = {
      addEventListener: vi.fn((name, fn) => { vvListeners[name] = fn; }),
      removeEventListener: vi.fn(),
    };

    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.fit = vi.fn();
    session.focus = vi.fn();

    // Key Rail mousedown calls preventDefault so tapping quick keys never dismisses IME
    const escBtn = f.host.querySelector('[data-wb-key="esc"]');
    const mdEv = new f.win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    escBtn.dispatchEvent(mdEv);
    expect(mdEv.defaultPrevented).toBe(true);

    // visualViewport resize must not detach/re-append owner.actions if already mounted inside .mobile-header
    const appendSpy = vi.spyOn(header, 'append');
    vvListeners.resize?.();
    expect(appendSpy).not.toHaveBeenCalled();

    // Clicking '输入' while drawer is already closed focuses synchronously without scheduling a 270ms fitTimer
    vi.useFakeTimers();
    try {
      session.fit.mockClear();
      f.host.querySelector('.mobile-terminal-keyboard').click();
      expect(session.focus).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300);
      expect(session.fit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    header.remove();
    f.api.unmount();
    f.close();
  });

  it('renders desktop quick action buttons beside more without stealing focus and exposes pinned mobile keyboard dismiss', async () => {
    const f = fixture();
    f.win.MobileUI.isMobile = () => true;
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];

    // Quick buttons exist in actions bar before the ⋯ menu; layout reveals on >=2 panes; mousedown preserves focus
    const quickBtns = [...f.win.document.querySelectorAll('.wb-quick-action')].map((b) => b.dataset.wbQuick);
    expect(quickBtns).toEqual(['layout', 'files']);
    const layoutQuick = f.win.document.querySelector('.wb-quick-action[data-wb-quick="layout"]');
    expect(layoutQuick.hidden).toBe(true);
    session.options.onPaneCount(2);
    expect(layoutQuick.hidden).toBe(false);
    session.options.onPaneCount(1);
    expect(layoutQuick.hidden).toBe(true);
    const filesQuick = f.win.document.querySelector('.wb-quick-action[data-wb-quick="files"]');
    const md = new f.win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    filesQuick.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    // Mobile pinned keyboard dismiss sits in tools outside quick-keys and blurs active textarea
    const dismiss = f.host.querySelector('.wb-mobile-kbd-dismiss');
    expect(dismiss).not.toBeNull();
    expect(f.host.querySelector('.mobile-terminal-quick-keys .wb-mobile-kbd-dismiss')).toBeNull();
    session.focus();
    expect(f.win.document.activeElement).toBe(session.term.textarea);
    dismiss.click();
    expect(f.win.document.activeElement).not.toBe(session.term.textarea);

    f.api.unmount();
    f.close();
  });

  it('forwards Router options on api.open and clears pendingFocusPane once onContext confirms it', async () => {
    const f = fixture();
    const view = await f.api.create({ serverId: 'dev', ...remote });
    f.api.open(view.id, { replace: true });
    expect(f.win.Router.go).toHaveBeenCalledWith(
      { name: 'workbench', params: { serverId: 'dev', viewId: view.id } },
      { replace: true },
    );

    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.selectPane = vi.fn(() => true);

    f.api.selectPane('%2');
    // Confirming %2 must clear pendingFocusPane so later switching to %3 is not snapped back.
    session.options.onContext({ serverId: 'dev', instanceId: remote.instanceId, sessionId: '$1', windowId: '@1', paneId: '%2' });
    session.selectPane.mockClear();
    session.options.onContext({ serverId: 'dev', instanceId: remote.instanceId, sessionId: '$1', windowId: '@1', paneId: '%3' });
    expect(session.selectPane).not.toHaveBeenCalled();

    f.api.unmount();
    f.close();
  });

  it('parks the active live workbench on api.park() and clears warmCache after idle timeout', async () => {
    vi.useFakeTimers();
    try {
      const dom = new JSDOM('<main id="host"></main><nav class="mobile-dock"></nav>', { url: 'https://panel.test' });
      const win = dom.window;
      const sessions = [];
      win.Api = { nodeUrl: (server, path) => '/n/' + server + path, workspaceUrl: (server, path) => '/n/' + server + '/api/workspace' + path,
        get: vi.fn(async () => ({ available: true, protocol: 1 })), post: vi.fn(async (_url, body) => ({ ...remote, requestId: body.requestId })), del: vi.fn() };
      win.Router = { go: vi.fn() };
      win.MobileUI = { isMobile: () => false };
      class Session {
        constructor(global, options) {
          this.options = options; this.target = options.target; this.status = 'live';
          this.context = { ...options.target, paneId: '%1' };
          this.term = { options: { fontSize: 14 }, textarea: global.document.createElement('textarea'), getSelection: () => '' };
          this.term.textarea.className = 'xterm-helper-textarea'; options.container.append(this.term.textarea);
          this.ready = Promise.resolve();
          this.parked = false;
          this.setParked = vi.fn((v) => { this.parked = v; });
          sessions.push(this);
        }
        requestContext() { return Promise.resolve(this.context); }
        requestResync = vi.fn(() => true);
        getPaneMeta = vi.fn(() => ({ cwd: '/srv/repo' }));
        fit() {} setVisible() {} send = vi.fn(() => true); paste = vi.fn(() => true);
        focus() { this.term.textarea.focus(); } dispose() { this.disposed = true; } refresh() {} setFontSize() {} copy() {}
      }
      const { createWorkbench } = await import('../../plugins/workbench/client/index.js');
      const api = createWorkbench(win, { storageScope: 'park-test', Session, parkIdleMs: 5000 });
      const host = win.document.getElementById('host');
      const view = await api.create({ serverId: 'dev', ...remote });
      await api.render('dev', view.id, { container: host });
      expect(sessions).toHaveLength(1);
      const first = sessions[0];

      api.park({ idleMs: 5000 });
      expect(first.disposed).not.toBe(true);
      expect(first.setParked).toHaveBeenCalledWith(true);

      // Returning before idle timeout reuses the exact same session without recreating it.
      await api.render('dev', view.id, { container: host });
      expect(sessions).toHaveLength(1);
      expect(first.setParked).toHaveBeenLastCalledWith(false);

      // Leaving past idle timeout disposes warmCache cleanly.
      api.park({ idleMs: 5000 });
      await vi.advanceTimersByTimeAsync(5010);
      expect(first.disposed).toBe(true);

      api.unmount();
      win.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prompts for optional pane label across split, add-pane, splitRich, and openGitPreview splits (allowing empty and cancel)', async () => {
    const f = fixture();
    const recordStageSplitIntent = vi.fn();
    f.win.BlockHost = { open: vi.fn(async () => {}) };
    f.win.Api.get = vi.fn(async (url) => {
      if (String(url).includes('/api/git/status')) return { root: '/srv/my-repo' };
      return { available: true, protocol: 1 };
    });
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.recordStageSplitIntent = recordStageSplitIntent;

    // 1. Named terminal via onAction('split')
    f.win.showPrompt = vi.fn(async () => '  数据库日志  ');
    await session.options.onAction('split', { paneId: '%1', direction: 'horizontal' });
    expect(f.win.showPrompt).toHaveBeenCalledWith(expect.objectContaining({ maxLength: 32 }));
    expect(recordStageSplitIntent).toHaveBeenCalledWith('right', '%1');
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1',
      direction: 'horizontal',
      label: '数据库日志',
    });

    // 2. Empty string via onAction('add-pane') omits label and still creates pane
    f.win.showPrompt = vi.fn(async () => '   ');
    await session.options.onAction('add-pane', { paneId: '%1', kind: 'terminal' });
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1',
      direction: 'horizontal',
    });

    // 3. Cancelled (null) sends zero Api.post calls and does not record split intent
    f.win.Api.post.mockClear();
    recordStageSplitIntent.mockClear();
    f.win.showPrompt = vi.fn(async () => null);
    await session.options.onAction('split', { paneId: '%1', direction: 'vertical' });
    expect(f.win.Api.post).not.toHaveBeenCalled();
    expect(recordStageSplitIntent).not.toHaveBeenCalled();

    // 4. Rich pane (browser) & Git split-right prompt once and forward trimmed label
    f.win.showPrompt = vi.fn(async () => '预览页');
    await session.options.onAction('split-rich', { paneId: '%1', direction: 'horizontal', kind: 'browser' });
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1',
      direction: 'horizontal',
      kind: 'browser',
      label: '预览页',
    });

    f.win.showPrompt = vi.fn(async () => 'Git差异');
    await session.options.onAction('open-git-preview', { paneId: '%1', mode: 'split-right' });
    expect(f.win.showPrompt).toHaveBeenCalledOnce();
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/windows/%401/panes', {
      paneId: '%1',
      direction: 'horizontal',
      kind: 'diff',
      payload: { path: '/srv/my-repo' },
      label: 'Git差异',
    });

    // 5. Git sidebar and replace modes do NOT pop naming prompt
    f.win.showPrompt = vi.fn(async () => 'should-not-prompt');
    f.win.Api.patch = vi.fn(async () => ({ ok: true }));
    await session.options.onAction('open-git-preview', { paneId: '%1', mode: 'sidebar' });
    await session.options.onAction('open-git-preview', { paneId: '%1', mode: 'replace' });
    expect(f.win.showPrompt).not.toHaveBeenCalled();

    f.close();
  });

  it('skips redundant refreshWorkspace on known sidebar window switch and deduplicates announceFocus', async () => {
    const f = fixture();
    let activeWinId = '@1';
    const v1 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' });
    const v2 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2' });
    const refreshWorkspace = vi.fn(async () => {});
    const renderCalls = [];
    const workspace = {
      instanceId: '42:123',
      sessions: [{
        id: '$1',
        name: 'main',
        windows: [
          { id: '@1', name: 'w1', panes: [{ id: '%1', index: 0, command: 'zsh', active: true }] },
          { id: '@2', name: 'w2', panes: [{ id: '%1', index: 0, command: 'zsh', active: true }, { id: '%2', index: 1, command: 'zsh', active: false }] },
        ],
      }],
    };
    f.win.PanelSlots = {
      hasPlugin: () => true,
      terminalViews: { register: vi.fn(() => () => {}) },
    };
    f.win.Store = {
      getState: () => ({ route: { name: 'workbench', params: { serverId: 'dev', viewId: activeWinId === '@1' ? v1.id : v2.id } } }),
    };
    f.win.AppShell = {
      escape: (s) => String(s),
      health: () => ({ capabilities: { windowStream: { available: true, protocol: 1 } } }),
      workspace: () => workspace,
      _findSession: (ws, sid) => ws.sessions.find((s) => s.id === sid),
      _findWindow: (sess, wid) => sess.windows.find((w) => w.id === wid),
      setTerminalHeader: vi.fn(),
      setHeader: vi.fn(),
      noteRecent: vi.fn(),
      render: () => renderCalls.push(1),
    };
    f.win.MsApp = { refreshWorkspace };
    f.win.TerminalTarget = { set: vi.fn() };
    f.win.Router = { current: () => ({ name: 'workbench', params: { serverId: 'dev', viewId: activeWinId === '@1' ? v1.id : v2.id } }), go: vi.fn(), isSame: () => false };

    const { registerWorkbenchShell } = await import('../../plugins/workbench/client/shell.js');
    const disposeShell = registerWorkbenchShell(f.win, f.api);

    let ctxEvents = 0;
    f.win.addEventListener('terminal-context-changed', () => { ctxEvents += 1; });
    let paneTitleEvents = 0;
    f.win.addEventListener('workbench-pane-title-changed', () => { paneTitleEvents += 1; });

    await f.api.render('dev', v1.id, { container: f.host });
    f.sessions[0].status = 'live';
    f.sessions[0].context = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1', clientId: 'c1', paneTitle: '工作视图优化' };
    f.sessions[0].options.onContext(f.sessions[0].context);
    const eventsAfterFirst = ctxEvents;
    expect(f.win.AppShell.setTerminalHeader).toHaveBeenLastCalledWith('dev', workspace, {
      sessionId: '$1',
      windowId: '@1',
      paneId: '%1',
      paneTitle: '工作视图优化',
    });
    // Duplicate ready/onContext on identical key does not emit duplicate terminal-context-changed
    await f.sessions[0].ready;
    expect(ctxEvents).toBe(eventsAfterFirst);

    // Updating paneTitle on the same paneId refreshes setTerminalHeader via workbench-pane-title-changed without extra terminal-context-changed or sidebar render
    const rendersBeforeTitle = renderCalls.length;
    const titleEventsBefore = paneTitleEvents;
    f.sessions[0].context = { ...f.sessions[0].context, paneTitle: '新窗格名称' };
    f.sessions[0].options.onContext(f.sessions[0].context);
    expect(ctxEvents).toBe(eventsAfterFirst);
    expect(paneTitleEvents).toBe(titleEventsBefore + 1);
    expect(renderCalls).toHaveLength(rendersBeforeTitle);
    expect(f.win.AppShell.setTerminalHeader).toHaveBeenLastCalledWith('dev', workspace, {
      sessionId: '$1',
      windowId: '@1',
      paneId: '%1',
      paneTitle: '新窗格名称',
    });

    // Switch to known @2 -> refreshWorkspace must NOT be called
    refreshWorkspace.mockClear();
    activeWinId = '@2';
    await f.api.render('dev', v2.id, { container: f.host });
    f.sessions[1].status = 'live';
    f.sessions[1].context = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2', clientId: 'c2' };
    f.sessions[1].options.onContext(f.sessions[1].context);
    expect(refreshWorkspace).not.toHaveBeenCalled();

    disposeShell();
    f.close();
  });

  it('dispatches anymux-locate-pane on data-locate="1" and anymux-new-pane on new-pane action', async () => {
    const f = fixture();
    const v1 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' });
    const workspace = {
      instanceId: '42:123',
      sessions: [{ id: '$1', name: 'main', windows: [{ id: '@1', name: 'Main', active: true, panes: [{ id: '%1', index: 0 }, { id: '%2', index: 1 }] }] }],
    };
    const pane2El = f.win.document.createElement('div');
    f.win.document.body.appendChild(pane2El);
    f.api.focusedSession = () => ({
      target: { serverId: 'dev', windowId: '@1' },
      panes: new Map([['%2', { el: pane2El }]]),
    });
    const registered = [];
    f.win.PanelSlots = {
      hasPlugin: () => true,
      terminalViews: { register: (entry) => { registered.push(entry); return () => {}; } },
    };
    f.win.AppShell = {
      escape: (s) => String(s),
      health: () => ({ capabilities: { windowStream: { available: true, protocol: 1 } } }),
      workspace: () => workspace,
      _findSession: (ws, sid) => ws.sessions.find((s) => s.id === sid),
      _findWindow: (sess, wid) => sess.windows.find((w) => w.id === wid),
      setTerminalHeader: vi.fn(),
      setHeader: vi.fn(),
      noteRecent: vi.fn(),
      render: vi.fn(),
    };
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => workspace) };
    f.win.TerminalTarget = { set: vi.fn() };
    f.win.Router = { current: () => ({ name: 'workbench', params: { serverId: 'dev', viewId: v1.id } }), go: vi.fn(), isSame: () => false };

    const { registerWorkbenchShell } = await import('../../plugins/workbench/client/shell.js');
    const disposeShell = registerWorkbenchShell(f.win, f.api);

    const located = [];
    const createdPanes = [];
    f.win.addEventListener('anymux-locate-pane', (e) => located.push(e.detail));
    f.win.addEventListener('anymux-new-pane', (e) => createdPanes.push(e.detail));

    const entry = registered[0];
    const row = f.win.document.createElement('div');
    row.dataset.session = '$1';
    row.dataset.window = '@1';
    row.dataset.pane = '%2';
    const node = f.win.document.createElement('button');
    node.dataset.session = '$1';
    node.dataset.window = '@1';
    node.dataset.pane = '%2';
    node.dataset.locate = '1';

    await entry.actions['open-workbench']({ serverId: 'dev', node, row, isCurrent: () => true });
    expect(located).toEqual([{ serverId: 'dev', windowId: '@1', paneId: '%2' }]);

    await entry.actions['new-pane']({ serverId: 'dev', node: row, row, isCurrent: () => true });
    expect(createdPanes).toEqual([{
      serverId: 'dev',
      windowId: '@1',
      options: { mode: 'standalone', kind: 'terminal' },
    }]);

    disposeShell();
    f.close();
  });

  it('forwards native Metal exitTransition and enterTransition directions across warm-cached window switches', async () => {
    const f = fixture();
    const prepNative = (s) => {
      s.nativeTerminal = true;
      s.nativeTransitions = true;
      s.setParked = vi.fn();
    };
    const v1 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@1', paneId: '%1' });
    const v2 = await f.api.create({ serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@2', paneId: '%2' });

    await f.api.render('dev', v1.id, { container: f.host });
    prepNative(f.sessions[0]);

    f.win.__anymuxPendingWindowTransition = { serverId: 'dev', windowId: '@2', dir: 1, until: Date.now() + 900 };
    await f.api.render('dev', v2.id, { container: f.host });
    prepNative(f.sessions[1]);
    expect(f.sessions[0].setParked).toHaveBeenCalledWith(true, { exitTransition: { dir: 1 } });

    f.win.__anymuxPendingWindowTransition = { serverId: 'dev', windowId: '@1', dir: -1, until: Date.now() + 900 };
    await f.api.render('dev', v1.id, { container: f.host });
    expect(f.sessions[1].setParked).toHaveBeenCalledWith(true, { exitTransition: { dir: -1 } });
    expect(f.sessions[0].setParked).toHaveBeenLastCalledWith(false, { enterTransition: { dir: -1 } });
    expect(f.win.__anymuxPendingWindowTransition).toBeNull();
    f.close();
  });

  it('preserves warm leaving pane and resolves cold landing pane without letting stale remote single-pane stageView hijack it', async () => {
    const f = fixture();
    const registered = [];
    f.win.PanelSlots = {
      hasPlugin: () => true,
      terminalViews: { register: (entry) => { registered.push(entry); return () => {}; } },
    };
    const workspace = {
      instanceId: '42:123',
      sessions: [{
        id: '$1',
        name: '工作环境管理',
        windows: [
          { id: '@1', name: 'win1', panes: [{ id: '%1', active: true }] },
          {
            id: '@4',
            name: 'tmux panel',
            panes: [
              { id: '%5', index: 0, active: false },
              { id: '%84', index: 1, active: false },
              { id: '%172', index: 2, active: true },
            ],
          },
        ],
      }],
    };
    let resolveRemoteStageView;
    const origGet = f.win.Api.get;
    f.win.Api.put = vi.fn(async () => ({ ok: true }));
    f.win.Api.get = vi.fn((url) => {
      if (String(url).includes('/api/workbench/stage-views')) {
        return new Promise((resolve) => { resolveRemoteStageView = resolve; });
      }
      return origGet(url);
    });
    f.win.AppShell = {
      workspace: () => workspace,
      health: () => ({ capabilities: { windowStream: { available: true, protocol: 1 }, stageViews: { available: true } } }),
      _findSession: (ws, sid) => ws?.sessions?.find((s) => s.id === sid),
      _findWindow: (sess, wid) => sess?.windows?.find((w) => w.id === wid),
      resolveWindowPane: vi.fn(() => ({ id: '%84' })),
      setTerminalHeader: vi.fn(),
      setHeader: vi.fn(),
      noteRecent: vi.fn(),
      render: vi.fn(),
    };
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => workspace) };
    f.win.TerminalTarget = { set: vi.fn() };
    f.win.Router = { current: () => ({ name: 'workbench', params: { serverId: 'dev', viewId: 'v-cold' } }), go: vi.fn(), isSame: () => false };

    const { registerWorkbenchShell } = await import('../../plugins/workbench/client/shell.js');
    const disposeShell = registerWorkbenchShell(f.win, f.api);

    // Cold click without data-pane resolves via AppShell.resolveWindowPane -> %84
    const node4 = f.win.document.createElement('button');
    node4.dataset.session = '$1';
    node4.dataset.window = '@4';
    await registered[0].actions['open-workbench']({ serverId: 'dev', node: node4, row: null, isCurrent: () => true });

    const createdView = f.api.list('dev').find((v) => v.windowId === '@4');
    await f.api.render('dev', createdView.id, { container: f.host });
    const coldSession = f.sessions.at(-1);
    expect(coldSession.options.initialPaneId).toBe('%84');
    coldSession.applyStageViewPrefs = vi.fn();

    await vi.waitFor(() => expect(resolveRemoteStageView).toBeTypeOf('function'));
    // Server stage-views returns a stale split stageGroup (%5 + %172) without initialTargetPaneId '%84'
    resolveRemoteStageView({
      version: 1,
      instanceId: '42:123',
      windows: {
        '@4': {
          mode: 'cockpit',
          stageGroup: {
            type: 'split',
            direction: 'horizontal',
            ratios: [0.5, 0.5],
            children: [{ type: 'pane', paneId: '%5' }, { type: 'pane', paneId: '%172' }],
          },
          activeStageGroupId: 'sg-1',
        },
      },
    });
    await vi.waitFor(() => expect(coldSession.applyStageViewPrefs).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'cockpit',
      stageGroup: { type: 'pane', paneId: '%84' },
    })));

    // Warm window click without data-pane preserves live leaving pane (no selectPane override)
    const selectSpy = vi.spyOn(f.api, 'selectPane');
    expect(f.api.isWarm(createdView.id)).toBe(true);
    await registered[0].actions['open-workbench']({ serverId: 'dev', node: node4, row: null, isCurrent: () => true });
    expect(selectSpy).not.toHaveBeenCalled();

    disposeShell();
    f.close();
  });

  it('requires confirmation before respawnPane when showConfirm is available, makes notice dismissible and auto-clearing, uses nativePath on mobile upload, and adds keyboard navigation to the command menu', async () => {
    const f = fixture();
    f.win.MobileUI.isMobile = () => true;
    const copied = [];
    f.win._copyToClipboard = vi.fn((t) => copied.push(t));
    f.win.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: { path: '/tmp/u/1.png', nativePath: 'C:/msys64/tmp/u/1.png' } }),
    }));
    f.win.FormData = class FakeFormData { append() {} };

    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];

    // 1. respawnPane prompts showConfirm; cancel aborts with 0 Api.post calls
    f.win.Api.post.mockClear();
    f.win.showConfirm = vi.fn(async () => false);
    const cancelled = await f.api.respawnPane('%1');
    expect(cancelled).toBeNull();
    expect(f.win.showConfirm).toHaveBeenCalledOnce();
    expect(f.win.Api.post).not.toHaveBeenCalled();

    // Confirming proceeds
    f.win.showConfirm = vi.fn(async () => true);
    await f.api.respawnPane('%1');
    expect(f.win.Api.post).toHaveBeenCalledWith('/n/dev/api/workspace/panes/%251/respawn', {});

    // 2. Mobile upload prefers nativePath, pastes into terminal, copies to clipboard, and shows dismissible/auto-clearing notice
    vi.useFakeTimers();
    try {
      const fileInput = f.host.querySelector('input[type="file"]');
      Object.defineProperty(fileInput, 'files', { value: [{ name: '1.png' }], configurable: true });
      fileInput.dispatchEvent(new f.win.Event('change'));
      await vi.advanceTimersByTimeAsync(10);
      expect(session.paste).toHaveBeenCalledWith('C:/msys64/tmp/u/1.png', '%1', { preserveBracketedPaste: true });
      expect(copied).toEqual(['C:/msys64/tmp/u/1.png']);
      const notice = f.host.querySelector('.wb-notice');
      expect(notice.hidden).toBe(false);
      expect(notice.textContent).toContain('C:/msys64/tmp/u/1.png');
      const closeNoticeBtn = notice.querySelector('.wb-notice-close');
      expect(closeNoticeBtn).not.toBeNull();
      closeNoticeBtn.click();
      expect(notice.hidden).toBe(true);

      // Re-trigger notice via upload and verify 5s auto-clear
      fileInput.dispatchEvent(new f.win.Event('change'));
      await vi.advanceTimersByTimeAsync(10);
      expect(notice.hidden).toBe(false);
      await vi.advanceTimersByTimeAsync(5100);
      expect(notice.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 3. Command menu supports ArrowDown / ArrowUp / Escape keyboard navigation
    const details = f.win.document.querySelector('.wb-workbench-menu');
    const summary = details.querySelector('summary');
    const items = [...details.querySelectorAll('.wb-menu-item')];
    expect(details.querySelector('.wb-command-menu').getAttribute('role')).toBe('menu');
    expect(items[0].getAttribute('role')).toBe('menuitem');
    summary.focus();
    summary.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(details.open).toBe(true);
    expect(f.win.document.activeElement).toBe(items[0]);
    items[0].dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(f.win.document.activeElement).toBe(items[1]);
    items[1].dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(details.open).toBe(false);
    expect(f.win.document.activeElement).toBe(summary);

    f.close();
  });

  it('captures focus in LayoutPicker so digits 1-5 never leak to terminal textarea, shows Chinese mode labels, and restores focus on close', async () => {
    const fs = await import('node:fs');
    const layoutPickerSrc = fs.readFileSync('plugins/layouts/client/js/layout-picker.js', 'utf8');
    const dom = new JSDOM('<!doctype html><body><button data-wb-quick="layout"></button><textarea class="xterm-helper-textarea"></textarea></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    let mode = 'tile';
    const session = {
      setStageMode: vi.fn((m) => { mode = m; }),
      getStageViewState: () => ({ mode, cockpitLayout: 'right', ribbonWidthPct: 68, workplaneZoom: 1, activePaneId: '%1', paneCount: 2, panes: [] }),
    };
    win.Workbench = { focusedSession: () => session };
    win.TerminalTarget = { serverId: 'local', windowId: '@1' };
    win.Api = { workspaceUrl: (_id, p) => p, get: vi.fn(async () => ({ panes: [], width: 80, height: 24 })), post: vi.fn(async () => ({})) };
    win.escapeHtml = (s) => String(s ?? '');
    win.eval(layoutPickerSrc);

    const xtermTa = win.document.querySelector('.xterm-helper-textarea');
    const leaked = [];
    xtermTa.addEventListener('keydown', (e) => leaked.push(e.key));
    xtermTa.focus();
    expect(win.document.activeElement).toBe(xtermTa);

    win.LayoutPicker.open();
    const pop = win.document.getElementById('lp-view-popover');
    // Focus moved out of terminal textarea into active mode card
    expect(pop.contains(win.document.activeElement)).toBe(true);
    expect(win.document.activeElement.dataset.vmode).toBe('tile');
    // Icon-only mode cards keep accessible Chinese labels without visible text captions
    expect(pop.querySelectorAll('.lp-mode-label')).toHaveLength(0);
    const ariaLabels = [...pop.querySelectorAll('.lp-mode-card')].map((el) => el.getAttribute('aria-label'));
    expect(ariaLabels).toEqual(['平铺', '驾驶舱', '纵深卡', '卷轴', '画布']);

    // Pressing '2' switches mode to cockpit and never leaks to xterm textarea
    const k2 = new win.KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true });
    win.document.activeElement.dispatchEvent(k2);
    expect(k2.defaultPrevented).toBe(true);
    expect(session.setStageMode).toHaveBeenCalledWith('cockpit');
    expect(leaked).toEqual([]);

    // ArrowRight navigates mode cards cleanly
    const arrow = new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    win.document.activeElement.dispatchEvent(arrow);
    expect(win.document.activeElement.dataset.vmode).toBe('deck');

    // Escape closes popover and restores focus back to terminal textarea
    win.document.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(pop.hidden).toBe(true);
    expect(win.document.activeElement).toBe(xtermTa);
    win.close();
  });

  it('evicts stale parked warm windows beyond the 3 hottest after idle eviction window while staying on terminal routes', async () => {
    vi.useFakeTimers();
    try {
      const dom = new JSDOM('<main id="host"></main><nav class="mobile-dock"></nav>', { url: 'https://panel.test' });
      const win = dom.window;
      const sessions = new Map();
      win.Api = {
        nodeUrl: (server, path) => '/n/' + server + path,
        workspaceUrl: (server, path) => '/n/' + server + '/api/workspace' + path,
        get: vi.fn(async () => ({ available: true, protocol: 1 })),
        post: vi.fn(async (_url, body) => ({ ...remote, requestId: body.requestId })),
        del: vi.fn(),
      };
      win.Router = { go: vi.fn() };
      win.MobileUI = { isMobile: () => false };
      class Session {
        constructor(global, options) {
          this.options = options;
          this.target = options.target;
          this.status = 'live';
          this.context = { ...options.target, paneId: '%1' };
          this.term = { options: { fontSize: 14 }, textarea: global.document.createElement('textarea'), getSelection: () => '' };
          this.term.textarea.className = 'xterm-helper-textarea';
          options.container.append(this.term.textarea);
          this.ready = Promise.resolve();
          this.parked = false;
          this.setParked = vi.fn((v) => { this.parked = v; });
          sessions.set(options.target.windowId, this);
        }
        requestContext() { return Promise.resolve(this.context); }
        requestResync = vi.fn(() => true);
        getPaneMeta = vi.fn(() => ({ cwd: '/srv/repo' }));
        fit() {} setVisible() {} send = vi.fn(() => true); paste = vi.fn(() => true);
        focus() {} dispose() { this.disposed = true; } refresh() {} setFontSize() {} copy() {}
      }
      const { createWorkbench } = await import('../../plugins/workbench/client/index.js');
      const api = createWorkbench(win, {
        storageScope: 'warm-lru-evict-test',
        Session,
        maxWarmViews: 12,
        warmHotCount: 3,
        warmIdleEvictMs: 10_000,
      });
      const host = win.document.getElementById('host');
      const views = [];
      for (let i = 1; i <= 6; i++) {
        views.push(await api.create({
          serverId: 'dev',
          instanceId: remote.instanceId,
          sessionId: '$1',
          windowId: '@' + i,
          title: 'win-' + i,
        }));
      }

      // Visit 6 windows sequentially -> @1..@5 are parked while @6 is mounted.
      for (const v of views) {
        await api.render('dev', v.id, { container: host });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(views.every((v) => api.isWarm(v.id))).toBe(true);

      // Advance past warmIdleEvictMs for the 2 oldest parked windows (@1, @2),
      // while the 3 most recent parked windows (@3, @4, @5) and active @6 stay hot.
      await vi.advanceTimersByTimeAsync(10_500);
      expect(sessions.get('@1').disposed).toBe(true);
      expect(sessions.get('@2').disposed).toBe(true);
      expect(api.isWarm(views[0].id)).toBe(false);
      expect(api.isWarm(views[1].id)).toBe(false);
      expect(api.isWarm(views[2].id)).toBe(true);
      expect(api.isWarm(views[3].id)).toBe(true);
      expect(api.isWarm(views[4].id)).toBe(true);
      expect(api.isWarm(views[5].id)).toBe(true);

      api.dispose();
      win.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('yields desktop activity to passive after 3.5s blur, honors native lifecycle events, and switches narrow add-pane splits to vertical', async () => {
    const f = fixture();
    let hidden = false;
    let isMobile = false;
    f.win.MobileUI = { isMobile: () => isMobile };
    Object.defineProperty(f.win.document, 'hidden', { configurable: true, get: () => hidden });
    const v1 = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', v1.id, { container: f.host });
    const session = f.sessions[0];
    session.setVisible = vi.fn();
    session.setActivity = vi.fn();
    let paneMeta = { width: 14, height: 26 };
    session.getPaneMeta = vi.fn(() => paneMeta);

    vi.useFakeTimers();
    try {
      // 1. Desktop blur schedules passive yield after 3.5s
      f.win.dispatchEvent(new f.win.Event('blur'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(session.setActivity).not.toHaveBeenCalledWith('passive');
      await vi.advanceTimersByTimeAsync(1600);
      expect(session.setActivity).toHaveBeenCalledWith('passive');

      // 2. Focus / user interaction immediately restores active
      session.setActivity.mockClear();
      f.win.dispatchEvent(new f.win.Event('focus'));
      expect(session.setActivity).toHaveBeenCalledWith('active');

      // 3. Pointer interaction cancels pending blur passive timer
      session.setActivity.mockClear();
      f.win.dispatchEvent(new f.win.Event('blur'));
      await vi.advanceTimersByTimeAsync(1500);
      f.win.document.dispatchEvent(new f.win.Event('pointerdown'));
      await vi.advanceTimersByTimeAsync(3000);
      expect(session.setActivity).not.toHaveBeenCalledWith('passive');
      expect(session.setActivity).toHaveBeenCalledWith('active');

      // 4. Mobile blur does NOT enter passive mode
      session.setActivity.mockClear();
      isMobile = true;
      f.win.dispatchEvent(new f.win.Event('blur'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(session.setActivity).not.toHaveBeenCalledWith('passive');
      isMobile = false;

      // 5. Native lifecycle bridge (macOS sleep/lock/minimize or Android onStop)
      session.setActivity.mockClear();
      session.setVisible.mockClear();
      f.win.document.dispatchEvent(new f.win.CustomEvent('anymux-native-activity', {
        detail: { state: 'hidden', immediate: true },
      }));
      expect(session.setActivity).toHaveBeenCalledWith('passive');
      expect(session.setVisible).toHaveBeenCalledWith(false);

      session.setActivity.mockClear();
      session.setVisible.mockClear();
      f.win.document.dispatchEvent(new f.win.CustomEvent('anymux-native-activity', {
        detail: { state: 'active', immediate: true },
      }));
      expect(session.setVisible).toHaveBeenCalledWith(true);
      expect(session.setActivity).toHaveBeenCalledWith('active');

      // 6. Narrow pane add-pane switches to vertical split; wide pane keeps horizontal split
      const posts = [];
      const origPost = f.win.Api.post;
      f.win.Api.post = vi.fn(async (url, body) => {
        posts.push({ url, body });
        return { ok: true };
      });
      await session.options.onAction('add-pane', { paneId: '%1', kind: 'terminal', label: '' });
      expect(posts.at(-1)?.body).toMatchObject({ paneId: '%1', direction: 'vertical' });

      paneMeta = { width: 60, height: 26 };
      await session.options.onAction('add-pane', { paneId: '%1', kind: 'terminal', label: '' });
      expect(posts.at(-1)?.body).toMatchObject({ paneId: '%1', direction: 'horizontal' });

      // 7. Zoomed pane with narrow underlying layout cell uses getPaneLayoutSize instead of zoomed meta.width
      paneMeta = { width: 148, height: 62 };
      session.getPaneLayoutSize = vi.fn(() => ({ width: 2, height: 63 }));
      await session.options.onAction('add-pane', { paneId: '%1', kind: 'terminal', label: '' });
      expect(posts.at(-1)?.body).toMatchObject({ paneId: '%1', direction: 'vertical' });
      f.win.Api.post = origPost;
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('closes mobile drawer and uploads even when photo picker returns during reconnect, then pastes once live', async () => {
    const f = fixture({ mobile: true });
    Object.defineProperty(f.win.document, 'hidden', { configurable: true, get: () => false });
    let capturedInstall = null;
    f.win.TerminalUpload = {
      install: vi.fn((el, opts) => { capturedInstall = { el, opts }; return () => {}; }),
      submit: vi.fn((el, files, kind, paneId) => {
        if (!capturedInstall || capturedInstall.el !== el) return false;
        void Promise.resolve(capturedInstall.opts.paste('/tmp/anymux-uploads/1_paste.png', paneId));
        return true;
      }),
    };
    const drawerMount = vi.fn((container, opts) => {
      const btn = f.win.document.createElement('button');
      btn.className = 'fab-drawer-upload-btn';
      btn.addEventListener('click', () => opts.onUpload?.());
      container.append(btn);
      return { setScene() {}, destroy() { container.replaceChildren(); } };
    });
    f.win.FabDrawer = { mount: drawerMount };
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.setVisible = vi.fn();
    session.setActivity = vi.fn();

    // Open tool drawer, tap upload button, and simulate mobile WS reconnecting while picker was open
    f.host.querySelector('.fab-tool').click();
    const drawerEl = f.host.querySelector('#workbench-key-drawer');
    expect(drawerEl.classList.contains('open')).toBe(true);
    const fileInput = f.host.querySelector('input[type="file"]');
    expect(fileInput.hidden).toBe(false);
    const clickSpy = vi.spyOn(fileInput, 'click');
    drawerEl.querySelector('.fab-drawer-upload-btn').click();
    expect(clickSpy).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    try {
      session.status = 'connecting';
      session.paste = vi.fn(() => session.status === 'live');
      const shot = new f.win.File(['png'], 'IMG_0001.HEIC', { type: '' });
      Object.defineProperty(fileInput, 'files', { value: [shot], configurable: true });
      fileInput.dispatchEvent(new f.win.Event('change'));

      // Drawer collapses immediately and upload proceeds despite transient connecting state
      expect(drawerEl.classList.contains('open')).toBe(false);
      expect(session.setVisible).toHaveBeenCalledWith(true);
      expect(session.setActivity).toHaveBeenCalledWith('active');
      expect(f.win.TerminalUpload.submit).toHaveBeenCalledWith(
        f.host.querySelector('.wb-window-terminal'),
        [shot],
        'image',
        '%1',
      );
      expect(session.paste).not.toHaveBeenCalled();

      // Reconnect completes after 150ms -> queued upload paste succeeds with preserveBracketedPaste
      await vi.advanceTimersByTimeAsync(120);
      session.status = 'live';
      await vi.advanceTimersByTimeAsync(80);
      expect(session.paste).toHaveBeenCalledOnce();
      expect(session.paste).toHaveBeenLastCalledWith('/tmp/anymux-uploads/1_paste.png', '%1', { preserveBracketedPaste: true });
    } finally {
      vi.useRealTimers();
    }

    f.api.unmount();
    f.close();
  });

  it('wakes a disconnected mobile session and waits to paste when returning from a long photo picker', async () => {
    const f = fixture({ mobile: true });
    let capturedInstall = null;
    f.win.TerminalUpload = {
      install: vi.fn((el, opts) => { capturedInstall = { el, opts }; return () => {}; }),
      submit: vi.fn((el, files, kind, paneId) => {
        if (!capturedInstall || capturedInstall.el !== el) return false;
        void Promise.resolve(capturedInstall.opts.paste('/tmp/anymux-uploads/2_gallery.jpg', paneId));
        return true;
      }),
    };
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];
    session.setVisible = vi.fn();
    session.setActivity = vi.fn();
    session.refresh = vi.fn(() => { session.status = 'connecting'; });
    session.paste = vi.fn(() => session.status === 'live');

    Object.defineProperty(f.win.document, 'hidden', { value: true, configurable: true });
    session.status = 'disconnected';

    vi.useFakeTimers();
    try {
      const fileInput = f.host.querySelector('input[type="file"]');
      const photo = new f.win.File(['jpg'], 'gallery.jpg', { type: 'image/jpeg' });
      Object.defineProperty(fileInput, 'files', { value: [photo], configurable: true });
      fileInput.dispatchEvent(new f.win.Event('change'));

      expect(session.setVisible).toHaveBeenCalledWith(true);
      expect(session.setActivity).toHaveBeenCalledWith('active');
      expect(session.refresh).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(120);
      session.status = 'live';
      await vi.advanceTimersByTimeAsync(80);
      expect(session.paste).toHaveBeenLastCalledWith('/tmp/anymux-uploads/2_gallery.jpg', '%1', { preserveBracketedPaste: true });
    } finally {
      vi.useRealTimers();
    }

    f.api.unmount();
    f.close();
  });

  it('movePanesToTarget moves a single pane into an existing window, prunes source stageView, refreshes workspace, focuses moved pane, and toasts', async () => {
    const f = fixture();
    f.win.Api.put = vi.fn(async () => ({}));
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => {}) };
    f.win.showToast = vi.fn();
    f.win.FilePreview = { forgetWindow: vi.fn() };
    const view = await f.api.create({
      serverId: 'dev',
      ...remote,
      stageView: {
        mode: 'cockpit',
        cockpitLayout: 'right',
        ribbonWidthPct: 68,
        stageGroup: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
        stageGroups: [{ id: 'sg-1', root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] }, activePaneId: '%1' }],
        activeStageGroupId: 'sg-1',
      },
    });
    await f.api.render('dev', view.id, { container: f.host });
    f.win.Api.post.mockResolvedValueOnce({
      paneId: '%2',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$1',
      targetWindowId: '@2',
    });

    f.win.__anymuxPaneDrag = { kind: 'stage-pane', paneId: '%2' };
    f.win.document.body.classList.add('is-dragging-pane');

    const res = await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%2',
      paneIds: ['%2'],
      targetWindowId: '@2',
      targetLabel: 'logs',
    });

    expect(res).toMatchObject({ paneId: '%2', targetWindowId: '@2', targetSessionId: '$1', sourceWindowClosed: false });
    expect(f.win.__anymuxPaneDrag).toBeNull();
    expect(f.win.document.body.classList.contains('is-dragging-pane')).toBe(false);
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/panes/%252/move', { targetWindowId: '@2' });
    expect(f.api.get(view.id).stageView.stageGroup).toEqual({ type: 'pane', paneId: '%1' });
    expect(f.api.get(view.id).stageView.stageGroups).toBeUndefined();
    expect(f.win.FilePreview.forgetWindow).not.toHaveBeenCalled();
    expect(f.win.MsApp.refreshWorkspace).toHaveBeenCalledWith('dev');
    expect(f.win.Router.go).toHaveBeenCalledWith(
      { name: 'terminal', params: { serverId: 'dev', sessionId: '$1', windowId: '@2', paneId: '%2' } },
      { replace: false },
    );
    expect(f.win.showToast).toHaveBeenCalledWith('已将窗格移至「logs」', 'info');
    f.close();
  });

  it('movePanesToTarget cleans up closed source window, suppresses window_closed redirect race, and replaces route', async () => {
    const f = fixture();
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => {}) };
    f.win.showToast = vi.fn();
    f.win.FilePreview = { forgetWindow: vi.fn() };
    f.win.Router.current = () => ({ name: 'workbench', params: { serverId: 'dev' } });
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });
    const session = f.sessions[0];

    f.win.Api.post.mockImplementationOnce(async () => {
      // Simulate WebSocket window_closed arriving while HTTP move is still in flight
      session.options.onState({ status: 'exited', reason: 'window_closed' });
      return {
        paneId: '%1',
        sourceWindowId: '@1',
        sourceSessionId: '$1',
        sourceWindowClosed: true,
        targetSessionId: '$1',
        targetWindowId: '@2',
      };
    });

    await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%1',
      targetWindowId: '@2',
      targetLabel: 'logs',
    });

    expect(f.win.FilePreview.forgetWindow).toHaveBeenCalledWith('dev', '@1', '42:123');
    expect(f.api.get(view.id)).toBeNull();
    expect(f.win.Router.go).toHaveBeenCalledTimes(1);
    expect(f.win.Router.go).toHaveBeenCalledWith(
      { name: 'terminal', params: { serverId: 'dev', sessionId: '$1', windowId: '@2', paneId: '%1' } },
      { replace: true },
    );
    f.close();
  });

  it('movePanesToTarget moves a multi-pane group into a new session window or warm-cached target window while preserving split topology', async () => {
    const f = fixture();
    f.win.Api.put = vi.fn(async () => ({}));
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => {}) };
    f.win.showToast = vi.fn();
    const groupTree = {
      type: 'split',
      dir: 'row',
      ratios: [0.4, 0.6],
      children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }],
    };

    // Case A: move 2-pane group to targetSessionId -> first pane creates @9, second joins @9, stage-views PUT + pending target view applied on create
    f.win.Api.post
      .mockResolvedValueOnce({
        paneId: '%1',
        sourceWindowId: '@1',
        sourceSessionId: '$1',
        sourceWindowClosed: false,
        targetSessionId: '$2',
        targetWindowId: '@9',
      })
      .mockResolvedValueOnce({
        paneId: '%2',
        sourceWindowId: '@1',
        sourceSessionId: '$1',
        sourceWindowClosed: false,
        targetSessionId: '$2',
        targetWindowId: '@9',
      });

    await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%1',
      paneIds: ['%1', '%2'],
      targetSessionId: '$2',
      groupId: 'sg-moved',
      stageGroup: groupTree,
      targetLabel: 'ops',
    });

    expect(f.win.Api.post.mock.calls).toEqual([
      ['/n/dev/api/workspace/panes/%251/move', { targetSessionId: '$2' }],
      ['/n/dev/api/workspace/panes/%252/move', { targetWindowId: '@9' }],
    ]);
    expect(f.win.Api.put).toHaveBeenCalledWith(
      '/n/dev/api/workbench/stage-views/%409',
      expect.objectContaining({
        mode: 'cockpit',
        stageGroup: groupTree,
        activeStageGroupId: 'sg-moved',
      }),
    );
    expect(f.win.Router.go).toHaveBeenLastCalledWith(
      { name: 'terminal', params: { serverId: 'dev', sessionId: '$2', windowId: '@9', paneId: '%1' } },
      { replace: false },
    );
    expect(f.win.showToast).toHaveBeenLastCalledWith('已将 2 个窗格移至「ops」新窗口', 'info');

    // Newly created view for @9 automatically receives the transferred stageView topology
    const createdTargetView = await f.api.create({
      serverId: 'dev',
      instanceId: '42:123',
      sessionId: '$2',
      windowId: '@9',
    });
    expect(createdTargetView.stageView).toMatchObject({
      mode: 'cockpit',
      stageGroup: groupTree,
      activeStageGroupId: 'sg-moved',
    });

    // Case B: move 2-pane group into an existing warm-cached target window (@2) -> merges stageGroups and evicts stale warmCache
    const targetView = await f.api.create({
      serverId: 'dev',
      instanceId: '42:123',
      sessionId: '$1',
      windowId: '@2',
      stageView: {
        mode: 'deck',
        cockpitLayout: 'left',
        ribbonWidthPct: 68,
        stageGroup: { type: 'split', dir: 'col', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%5' }, { type: 'pane', paneId: '%6' }] },
        stageGroups: [{ id: 'sg-old', root: { type: 'split', dir: 'col', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%5' }, { type: 'pane', paneId: '%6' }] }, activePaneId: '%5' }],
        activeStageGroupId: 'sg-old',
      },
    });
    const sourceView = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', targetView.id, { container: f.host });
    await f.api.render('dev', sourceView.id, { container: f.host }); // parks targetView into warmCache
    expect(f.api.isWarm(targetView.id)).toBe(true);

    f.win.Api.post.mockClear();
    f.win.Api.post
      .mockResolvedValueOnce({ paneId: '%1', sourceWindowId: '@1', sourceSessionId: '$1', sourceWindowClosed: false, targetSessionId: '$1', targetWindowId: '@2' })
      .mockResolvedValueOnce({ paneId: '%2', sourceWindowId: '@1', sourceSessionId: '$1', sourceWindowClosed: false, targetSessionId: '$1', targetWindowId: '@2' });

    await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%2',
      paneIds: ['%1', '%2'],
      targetWindowId: '@2',
      groupId: 'sg-transfer',
      stageGroup: groupTree,
      targetLabel: 'logs',
    });

    expect(f.api.isWarm(targetView.id)).toBe(false); // stale warmCache evicted for clean remount
    const updatedTarget = f.api.get(targetView.id);
    expect(updatedTarget.stageView.mode).toBe('deck'); // preserves existing spatial mode
    expect(updatedTarget.stageView.stageGroup).toEqual(groupTree);
    expect(updatedTarget.stageView.activeStageGroupId).toBe('sg-transfer');
    expect(updatedTarget.stageView.stageGroups.map((g) => g.id)).toEqual(['sg-old', 'sg-transfer']);
    f.close();
  });

  it('movePanesToTarget follows cross-session single-pane window move and reports API failures with error toast', async () => {
    const f = fixture();
    f.win.MsApp = { refreshWorkspace: vi.fn(async () => {}) };
    f.win.showToast = vi.fn();
    const view = await f.api.create({ serverId: 'dev', ...remote });
    await f.api.render('dev', view.id, { container: f.host });

    // Cross-session single-pane move keeps windowId=@1 under new sessionId=$2 and disposes mounted so render remounts with new sessionId
    const oldSession = f.sessions[0];
    f.win.Api.post.mockResolvedValueOnce({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$2',
      targetWindowId: '@1',
    });
    await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%1',
      targetSessionId: '$2',
      targetLabel: 'ops',
    });
    expect(f.api.get(view.id)?.sessionId).toBe('$2');
    expect(oldSession.disposed).toBe(true);
    expect(f.api.focusedSession()).toBeNull();
    await f.api.render('dev', view.id, { container: f.host });
    expect(f.sessions).toHaveLength(2);
    expect(f.sessions[1].target.sessionId).toBe('$2');

    // Moving a multi-pane group into the currently mounted target window updates it via applyStageViewPrefs
    const mountedTargetSession = f.sessions[1];
    mountedTargetSession.applyStageViewPrefs = vi.fn();
    const groupTree = {
      type: 'split',
      dir: 'row',
      ratios: [0.5, 0.5],
      children: [{ type: 'pane', paneId: '%7' }, { type: 'pane', paneId: '%8' }],
    };
    f.win.Api.post
      .mockResolvedValueOnce({ paneId: '%7', sourceWindowId: '@4', sourceSessionId: '$1', sourceWindowClosed: false, targetSessionId: '$2', targetWindowId: '@1' })
      .mockResolvedValueOnce({ paneId: '%8', sourceWindowId: '@4', sourceSessionId: '$1', sourceWindowClosed: false, targetSessionId: '$2', targetWindowId: '@1' });
    await f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@4',
      paneId: '%7',
      paneIds: ['%7', '%8'],
      targetWindowId: '@1',
      groupId: 'sg-live-target',
      stageGroup: groupTree,
      targetLabel: 'ops',
    });
    expect(mountedTargetSession.applyStageViewPrefs).toHaveBeenCalledWith(expect.objectContaining({
      stageGroup: groupTree,
      activeStageGroupId: 'sg-live-target',
    }));

    // Error surfaces friendly toast and rejects without swallowing
    f.win.Api.post.mockRejectedValueOnce(new Error('目标窗口不存在'));
    await expect(f.api.movePanesToTarget({
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%1',
      targetWindowId: '@99',
    })).rejects.toThrow('目标窗口不存在');
    expect(f.win.showToast).toHaveBeenLastCalledWith('移动窗格失败：目标窗口不存在', 'error');

    // onAction('move-to-window') invokes movePanesToTarget
    f.win.Api.post.mockResolvedValueOnce({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$2',
      sourceWindowClosed: false,
      targetSessionId: '$1',
      targetWindowId: '@2',
    });
    await f.sessions[1].options.onAction('move-to-window', {
      serverId: 'dev',
      sourceWindowId: '@1',
      paneId: '%1',
      targetWindowId: '@2',
      targetLabel: 'logs',
    });
    expect(f.win.Api.post).toHaveBeenLastCalledWith('/n/dev/api/workspace/panes/%251/move', { targetWindowId: '@2' });
    f.close();
  });

  it('exposes getStageMode(serverId, windowId) across mounted, warm, saved, and server stage-views, and triggers AppShell.render on stageMode mount/switch', async () => {
    const f = fixture();
    const renderSpy = vi.fn();
    f.win.AppShell = {
      render: renderSpy,
      workspace: () => ({ instanceId: '42:123', sessions: [] }),
    };
    f.win.Api.put = vi.fn(async () => ({}));
    f.win.Api.get = vi.fn(async (url) => {
      if (url.includes('/api/workbench/stage-views')) {
        return {
          version: 1,
          instanceId: '42:123',
          windows: {
            '@3': { mode: 'workplane', cockpitLayout: 'right', ribbonWidthPct: 68 },
          },
        };
      }
      return { available: true, protocol: 1 };
    });

    expect(f.api.getStageMode('dev', '@99')).toBeNull();

    // Saved view mode before mount
    const savedOnly = await f.api.create({
      serverId: 'dev',
      instanceId: '42:123',
      sessionId: '$1',
      windowId: '@2',
      stageView: { mode: 'deck', cockpitLayout: 'right', ribbonWidthPct: 68 },
    });
    expect(f.api.getStageMode('dev', '@2')).toBe('deck');

    // Mount @1 -> triggers AppShell.render once with initial mode
    const view1 = await f.api.create({
      serverId: 'dev',
      ...remote,
      stageView: { mode: 'tile', cockpitLayout: 'right', ribbonWidthPct: 68 },
    });
    renderSpy.mockClear();
    await f.api.render('dev', view1.id, { container: f.host });
    const session1 = f.sessions[0];
    session1.stageMode = 'tile';
    session1.getStageViewState = () => ({ mode: session1.stageMode, cockpitLayout: 'right', ribbonWidthPct: 68 });
    expect(f.api.getStageMode('dev', '@1')).toBe('tile');
    expect(renderSpy).toHaveBeenCalledTimes(1);

    // Server stage-views hydrated cache answers unknown local window @3
    await Promise.resolve();
    await Promise.resolve();
    expect(f.api.getStageMode('dev', '@3')).toBe('workplane');

    // Switching stageMode via onStageViewChange updates getStageMode and triggers AppShell.render
    renderSpy.mockClear();
    session1.stageMode = 'cockpit';
    session1.options.onStageViewChange({ mode: 'cockpit', cockpitLayout: 'right', ribbonWidthPct: 68 }, { persist: true });
    expect(f.api.getStageMode('dev', '@1')).toBe('cockpit');
    expect(renderSpy).toHaveBeenCalledTimes(1);

    // Redundant onStageViewChange with same mode does NOT spam AppShell.render
    session1.options.onStageViewChange({ mode: 'cockpit', cockpitLayout: 'left', ribbonWidthPct: 68 }, { persist: true });
    expect(renderSpy).toHaveBeenCalledTimes(1);

    // Switching to @2 parks @1 in warmCache; getStageMode still reads both mounted @2 and warm @1
    renderSpy.mockClear();
    await f.api.render('dev', savedOnly.id, { container: f.host });
    expect(f.api.isWarm(view1.id)).toBe(true);
    expect(f.api.getStageMode('dev', '@1')).toBe('cockpit');
    expect(f.api.getStageMode('dev', '@2')).toBe('deck');
    expect(renderSpy).toHaveBeenCalledTimes(1);
    f.close();
  });

  it('clears pendingFocusPane before re-entrant session.selectPane callbacks to prevent stack overflow on window switch', async () => {
    const f = fixture();
    const view1 = await f.api.create({ serverId: 'dev', ...remote });
    const view2 = await f.api.create({
      serverId: 'dev',
      instanceId: '42:123',
      sessionId: '$1',
      windowId: '@2',
    });
    await f.api.render('dev', view1.id, { container: f.host });

    // Switch to @2 with a pending target pane (mirrors clicking a sidebar window row with paneId)
    f.api.open(view2.id);
    expect(f.api.selectPane('%54')).toBe(false);
    await f.api.render('dev', view2.id, { container: f.host });
    const session2 = f.sessions[1];

    // Real SeamWindowSession.selectPane synchronously invokes _syncActivePaneState -> _syncChromelessState -> onPaneCount.
    const availablePanes = new Set();
    let selectCalls = 0;
    session2.selectPane = vi.fn((paneId) => {
      selectCalls += 1;
      if (!availablePanes.has(paneId)) return false;
      session2.options.onPaneCount(availablePanes.size);
      session2.options.onContext({ sessionId: '$1', windowId: '@2', paneId });
      return true;
    });

    // First layout arrives before %54 exists -> pendingFocusPane must stay queued.
    availablePanes.add('%50');
    expect(() => session2.options.onPaneCount(1)).not.toThrow();
    expect(selectCalls).toBe(1);

    // Next layout contains %54 -> selectPane runs once without recursing through onPaneCount / onContext.
    availablePanes.add('%54');
    expect(() => session2.options.onPaneCount(2)).not.toThrow();
    expect(selectCalls).toBe(2);
    expect(session2.selectPane).toHaveBeenLastCalledWith('%54');

    // Direct Workbench.selectPane() on a mounted session whose selectPane synchronously calls onPaneCount must also not recurse.
    expect(f.api.selectPane('%50')).toBe(true);
    expect(selectCalls).toBe(3);

    // Warm-cache restore with pendingFocusPane must also not recurse.
    f.api.open(view1.id);
    expect(f.api.selectPane('%1')).toBe(false);
    const session1 = f.sessions[0];
    let warmSelectCalls = 0;
    session1.selectPane = vi.fn((paneId) => {
      warmSelectCalls += 1;
      session1.options.onPaneCount(1);
      return paneId === '%1';
    });
    await expect(f.api.render('dev', view1.id, { container: f.host })).resolves.toBeUndefined();
    expect(warmSelectCalls).toBe(1);

    f.api.unmount();
    f.close();
  });
});
