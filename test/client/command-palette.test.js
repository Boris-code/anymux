import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync('plugins/ui/client/js/command-palette.js', 'utf8');
const router = readFileSync('plugins/ui/client/js/router.js', 'utf8');
const store = readFileSync('plugins/ui/client/js/store.js', 'utf8');
let dom;
afterEach(() => dom?.window.close());

function setup() {
  dom = new JSDOM('<button id="opener">快速切换</button><button id="outside">外部</button>', {
    url: 'https://palette.test/', runScripts: 'outside-only',
  });
  const win = dom.window;
  win.fetch = vi.fn(() => { throw new Error('Palette must not fetch'); });
  win.api = { get: vi.fn(() => { throw new Error('Palette must not fetch'); }) };
  win.eval(source);
  return { win, doc: win.document, palette: win.CommandPalette };
}

function key(win, element, value, extra = {}) {
  element.dispatchEvent(new win.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }));
}

function search(win, doc, value) {
  const input = doc.querySelector('[role="combobox"]');
  input.value = value;
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  return input;
}

describe('command palette destinations and focus', () => {
  it('provides mobile result hierarchy, a touch cancel action and a keyboard-accessible clear action', () => {
    const { win, doc, palette } = setup();
    win.MobileUI = { isMobile: () => true };
    win.eval(router); win.eval(store);
    win.Store.setServers([{ id: 'local', name: '本机' }]);
    win.Store.setWorkspace('local', { sessions: [{ id: '$0', name: '产品开发', windows: [
      { id: '@1', name: '构建任务', panes: [{ id: '%1', command: 'npm' }] },
    ] }] });
    palette.open(doc.getElementById('opener'));
    expect(doc.querySelector('.cmd-palette-is-mobile')).not.toBeNull();
    expect(doc.querySelector('.cmd-palette-close').textContent).toBe('取消');
    expect(doc.querySelector('.cmd-palette-footer').textContent).not.toContain('Esc');
    const input = search(win, doc, '构建');
    expect(doc.querySelector('.cmd-palette-item-name').textContent).toBe('构建任务');
    expect(doc.querySelector('.cmd-palette-item-meta').textContent).toContain('本机 / 产品开发');
    expect(doc.querySelector('.cmd-palette-item-kind').textContent).toBe('窗口');
    key(win, input, 'Tab');
    expect(doc.activeElement).toBe(doc.querySelector('.cmd-palette-clear'));
    key(win, doc.activeElement, 'Tab');
    expect(doc.activeElement).toBe(doc.querySelector('.cmd-palette-close'));
    doc.querySelector('.cmd-palette-clear').click();
    expect(input.value).toBe('');
    expect(doc.activeElement).toBe(input);
    expect(doc.querySelector('.cmd-palette-clear').hidden).toBe(true);
    doc.querySelector('.cmd-palette-close').click();
    expect(palette.isOpen()).toBe(false);
  });

  it('searches cached cross-server windows, ranks live recents, navigates stable IDs and traps/restores focus', () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    win.Store.setServers([{ id: 'local', name: '本机' }, { id: 'ssh-prod', name: '开发服务器' }]);
    for (const [id, windows] of [
      ['local', [{ id: '@1', index: 0, name: '工作区', panes: [{ id: '%1', command: 'zsh' }] }]],
      ['ssh-prod', [
        { id: '@1', index: 0, name: '接口服务', panes: [{ id: '%1', command: 'node' }, { id: '%2', command: 'npm', active: true }] },
        { id: '@2', index: 1, name: '<部署>', panes: [{ id: '%3', command: '<script>' }] },
      ]],
    ]) win.Store.setWorkspace(id, { serverId: id, sessions: [{ id: '$1', name: '产品开发', windows }] });
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'ssh-prod' } });
    win.AppShell = {
      recentTargets: () => [{ serverId: 'ssh-prod', windowId: '@2' }, { serverId: 'gone', windowId: '@9' }],
      icon: () => '<svg class="ms-icon" viewBox="0 0 24 24"><path d="M1 1h2"/></svg>',
    };
    win.state = { sessions: [{ name: '旧数据', windowDetails: [{ index: 0, name: '不应出现' }] }] };
    const go = vi.spyOn(win.Router, 'go');
    const opener = doc.getElementById('opener');
    opener.focus();
    palette.open(opener);
    const input = doc.querySelector('[role="combobox"]');
    expect(doc.activeElement).toBe(input);
    expect(doc.querySelector('[role="dialog"]').getAttribute('aria-modal')).toBe('true');
    expect(doc.querySelector('[role="option"]').textContent).toContain('<部署>');
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.body.textContent).not.toContain('旧数据');
    expect(doc.body.textContent).not.toContain('gone');
    expect(input.getAttribute('aria-controls')).toBe(doc.querySelector('[role="listbox"]').id);
    const firstId = input.getAttribute('aria-activedescendant');
    key(win, input, 'ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).not.toBe(firstId);
    key(win, input, 'ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(firstId);
    key(win, input, 'Tab');
    expect(doc.activeElement).toBe(doc.querySelector('.cmd-palette-close'));
    key(win, doc.activeElement, 'Tab');
    expect(doc.activeElement).toBe(input);
    key(win, input, 'Tab', { shiftKey: true });
    expect(doc.activeElement).toBe(doc.querySelector('.cmd-palette-close'));
    doc.getElementById('outside').focus();
    expect(doc.activeElement).toBe(input);
    search(win, doc, '不存在的目的地');
    expect(doc.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(doc.querySelector('[role="status"]').textContent).toContain('没有匹配');
    key(win, input, 'Enter');
    expect(go).not.toHaveBeenCalled();
    search(win, doc, '开发服务器 接口');
    expect(doc.querySelectorAll('[role="option"]')).toHaveLength(1);
    key(win, input, 'Enter', { isComposing: true });
    expect(go).not.toHaveBeenCalled();
    const focus = vi.spyOn(opener, 'focus');
    key(win, input, 'Enter');
    expect(go).toHaveBeenCalledWith({ name: 'terminal', params: {
      serverId: 'ssh-prod', sessionId: '$1', windowId: '@1', paneId: '%2',
    } });
    expect(win.location.hash).toBe('#/terminal/ssh-prod/%241/%401/%252');
    expect(doc.querySelector('[role="dialog"]')).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    palette.open(opener);
    key(win, doc.querySelector('input'), 'Escape');
    expect(doc.activeElement).toBe(opener);
    expect(focus).toHaveBeenCalledOnce();
    palette.open(opener);
    opener.remove();
    palette.close();
    expect(focus).toHaveBeenCalledOnce();
    palette.open();
    search(win, doc, '状态');
    key(win, doc.querySelector('input'), 'Enter');
    expect(go).toHaveBeenLastCalledWith({ name: 'server', params: { serverId: 'ssh-prod', section: 'performance' } });
    expect(win.fetch).not.toHaveBeenCalled();
    expect(win.api.get).not.toHaveBeenCalled();
  });

  it('dismisses transient preview before navigation even when the router stays on the same route', () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    const closeModal = vi.fn(); win.FilePreview = { closeModal };
    const go = vi.spyOn(win.Router, 'go').mockImplementation(() => {});
    palette.open(doc.getElementById('opener'));
    expect(palette.isOpen()).toBe(true);
    key(win, search(win, doc, '设置'), 'Enter');
    expect(closeModal).toHaveBeenCalledOnce();
    expect(go).toHaveBeenCalledOnce();
    expect(closeModal.mock.invocationCallOrder[0]).toBeLessThan(go.mock.invocationCallOrder[0]);
    expect(palette.isOpen()).toBe(false);
  });

  it('offers no window from the legacy state before the workspaces arrive, and asks the network nothing', () => {
    const { win, doc, palette } = setup();
    win.state = { sessions: [{ name: '中文会话', windowDetails: [{ index: 2, name: '日志窗口', panes: [{ id: '%8', command: 'tail' }] }] }] };
    win.navigate = vi.fn();
    doc.getElementById('opener').focus();
    palette.open();
    search(win, doc, '中文 日志');
    expect([...doc.querySelectorAll('.cmd-palette-overlay [role="option"]')].map((row) => row.textContent).join(' ')).not.toContain('日志窗口');
    expect(win.navigate).not.toHaveBeenCalled();
    expect(win.fetch).not.toHaveBeenCalled();
    expect(win.api.get).not.toHaveBeenCalled();
    palette.open();
    doc.querySelector('.cmd-palette-overlay').click();
    expect(doc.querySelector('.cmd-palette-overlay')).toBeNull();
    palette.close();
  });

  it('omits internal sessions from command palette window results', () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    win.Store.setServers([{ id: 'local', name: '本机' }]);
    win.Store.setWorkspace('local', {
      sessions: [
        { id: '$0', name: 'DataAnt', windows: [{ id: '@0', name: 'Windows', panes: [{ id: '%1', command: 'zsh' }] }] },
        { id: '$99', name: '_anymux-internal', internal: true, windows: [{ id: '@99', name: 'team-run_hidden', panes: [{ id: '%99', command: 'codex' }] }] },
      ],
    });
    palette.open(doc.getElementById('opener'));
    search(win, doc, 'team-run_hidden');
    expect(doc.querySelectorAll('[role="option"]')).toHaveLength(0);
    palette.close();
  });

  it('removes clutter copy, supports clickable mode exit, async file loading state, and pointer-delta mousemove guard', async () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    win.Store.setServers([{ id: 'local', name: '本机' }]);
    win.Store.setWorkspace('local', {
      sessions: [{
        id: '$0',
        name: 'work',
        windows: [
          { id: '@1', name: 'alpha', panes: [{ id: '%1', command: 'zsh' }] },
          { id: '@2', name: 'beta', panes: [{ id: '%2', command: 'node' }] },
        ],
      }],
    });
    let resolveIndex;
    win.Blocks = {
      fileIndex: () => new Promise((resolve) => { resolveIndex = resolve; }),
    };

    palette.open(doc.getElementById('opener'));
    expect(doc.querySelector('.cmd-palette-heading').textContent).toBe('搜索工作区');
    expect(doc.querySelector('.cmd-palette-status').classList.contains('is-sr-only')).toBe(true);
    expect(doc.querySelector('.cmd-palette-footer').textContent).toContain('Esc');
    expect(doc.querySelector('.cmd-palette-footer').textContent).not.toContain('esc');

    // Stationary pointer coordinates do not hijack keyboard selection
    const rows = doc.querySelectorAll('[role="option"]');
    rows[1].dispatchEvent(new win.MouseEvent('mousemove', { clientX: 100, clientY: 120, bubbles: true }));
    expect(rows[1].getAttribute('aria-selected')).toBe('true');
    key(win, doc.querySelector('[role="combobox"]'), 'ArrowUp');
    expect(rows[0].getAttribute('aria-selected')).toBe('true');
    rows[1].dispatchEvent(new win.MouseEvent('mousemove', { clientX: 100, clientY: 120, bubbles: true }));
    expect(rows[0].getAttribute('aria-selected')).toBe('true');

    // Enter file mode via '/' -> shows loading indicator, clickable mode chip exits mode
    search(win, doc, '/');
    const chip = doc.querySelector('.cmd-palette-mode');
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.hidden).toBe(false);
    expect(doc.querySelector('.cmd-palette-loading')).not.toBeNull();
    expect(doc.querySelector('.cmd-palette-status').classList.contains('is-sr-only')).toBe(false);
    resolveIndex({ root: '/repo', files: ['src/app.js'], truncated: false, open: vi.fn() });
    await new Promise((r) => setTimeout(r, 0));
    expect(doc.querySelector('.cmd-palette-loading')).toBeNull();
    expect(doc.querySelector('[role="option"]').textContent).toContain('app.js');

    chip.click();
    expect(chip.hidden).toBe(true);
    expect(doc.activeElement).toBe(doc.querySelector('[role="combobox"]'));

    // Empty hint is concise
    search(win, doc, 'zzz-no-match');
    expect(doc.querySelector('.cmd-palette-empty').textContent).toBe('无匹配结果');
    palette.close();
  });

  it('clears search cache on close, leads with window name on desktop, indexes non-active split panes, and supports Ctrl+N/Ctrl+P wrap-around off input', () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    const goSpy = vi.spyOn(win.Router, 'go');
    win.Store.setServers([{ id: 'local', name: '本机' }]);
    win.Store.setWorkspace('local', {
      sessions: [{
        id: '$0',
        name: 'WorkSession',
        windows: [{
          id: '@1',
          name: 'EditorWin',
          panes: [
            { id: '%1', command: 'nvim', active: true },
            { id: '%2', command: 'pytest', label: '测试监视', active: false },
          ],
        }],
      }],
    });

    palette.open(doc.getElementById('opener'));
    // Desktop window row puts window name first in display title and session in meta
    const allOptions = [...doc.querySelectorAll('[role="option"]')];
    const winRow = allOptions.find((o) => o.querySelector('.cmd-palette-item-name')?.textContent === 'EditorWin');
    expect(winRow).toBeTruthy();
    expect(winRow.querySelector('.cmd-palette-item-meta').textContent).toContain('WorkSession');

    // Empty query does not surface non-active split pane row
    expect(allOptions.some((o) => o.textContent.includes('测试监视'))).toBe(false);

    // Searching by split pane label/command surfaces the non-active split pane and jumps directly to %2
    search(win, doc, 'pytest');
    const splitOptions = [...doc.querySelectorAll('[role="option"]')];
    expect(splitOptions.some((o) => o.textContent.includes('测试监视'))).toBe(true);
    const splitRow = splitOptions.find((o) => o.textContent.includes('测试监视'));
    splitRow.click();
    expect(goSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: 'terminal',
      params: expect.objectContaining({ windowId: '@1', paneId: '%2' }),
    }));

    // Add a new window AFTER closing -> reopening must NOT serve stale _lastSearchState
    win.Store.setWorkspace('local', {
      sessions: [{
        id: '$0',
        name: 'WorkSession',
        windows: [
          { id: '@1', name: 'EditorWin', panes: [{ id: '%1', command: 'nvim', active: true }] },
          { id: '@2', name: 'FreshWin', panes: [{ id: '%3', command: 'zsh', active: true }] },
        ],
      }],
    });
    palette.open(doc.getElementById('opener'));
    const reopenedTitles = [...doc.querySelectorAll('[role="option"] .cmd-palette-item-name')].map((el) => el.textContent);
    expect(reopenedTitles).toContain('FreshWin');

    // Ctrl+N / Ctrl+P wrap-around works even when focus moved off the input to a button inside overlay
    const closeBtn = doc.querySelector('.cmd-palette-close');
    closeBtn.focus();
    const opts = doc.querySelectorAll('[role="option"]');
    expect(opts[0].getAttribute('aria-selected')).toBe('true');
    closeBtn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(opts[opts.length - 1].getAttribute('aria-selected')).toBe('true');
    closeBtn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(opts[0].getAttribute('aria-selected')).toBe('true');
    palette.close();
  });

  it('supports Tern-style category tabs (all/commands/files/sessions/windows/panes/hosts), query preservation, prefix sync, and arrow-key category switching', async () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    const goSpy = vi.spyOn(win.Router, 'go');
    const runCmd = vi.fn();
    win.PanelSlots = {
      commands: {
        list: () => [
          { id: 'git', title: '打开 Git', icon: 'git', keys: 'Alt+Shift+G', keywords: 'git diff', run: runCmd },
          { id: 'theme', title: '切换主题', icon: 'theme', keys: 'Alt+Shift+Y', keywords: 'theme color', run: vi.fn() },
        ],
      },
    };
    win.Store.setServers([
      { id: 'local', name: '本机' },
      { id: 'gpu-1', name: '算力节点' },
    ]);
    win.Store.setWorkspace('local', {
      sessions: [{
        id: '$0',
        name: 'DataAnt',
        windows: [{
          id: '@1',
          name: '主工作台',
          active: true,
          panes: [
            { id: '%1', command: 'codex', title: '了解 codex-acp 用途', active: true },
            { id: '%2', command: 'fish', label: '日志观察', active: false },
          ],
        }],
      }],
    });
    win.Store.setWorkspace('gpu-1', {
      sessions: [{
        id: '$2',
        name: 'Train',
        windows: [{
          id: '@5',
          name: 'GPU监控',
          panes: [{ id: '%9', command: 'nvtop', active: true }],
        }],
      }],
    });
    win.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%1' } });
    let resolveFiles;
    win.Blocks = {
      fileIndex: () => new Promise((resolve) => { resolveFiles = resolve; }),
    };

    palette.open(doc.getElementById('opener'));
    const tablist = doc.querySelector('.cmd-palette-tabs[role="tablist"]');
    expect(tablist).not.toBeNull();
    const tabs = [...tablist.querySelectorAll('.cmd-palette-tab[role="tab"]')];
    expect(tabs.map((t) => t.dataset.category)).toEqual(['all', 'commands', 'files', 'sessions', 'windows', 'panes', 'hosts']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    // Click 'sessions' tab: only sessions shown, current session marked
    const sessionsTab = tablist.querySelector('[data-category="sessions"]');
    sessionsTab.click();
    expect(sessionsTab.getAttribute('aria-selected')).toBe('true');
    expect(doc.querySelector('.cmd-palette-mode').hidden).toBe(true);
    const sessionRows = [...doc.querySelectorAll('[role="option"]')];
    expect(sessionRows).toHaveLength(2);
    expect(sessionRows[0].textContent).toContain('DataAnt');
    expect(sessionRows[0].textContent).toContain('当前');

    // Click 'panes' tab: surfaces ALL panes including non-active split panes even with empty query
    const panesTab = tablist.querySelector('[data-category="panes"]');
    panesTab.click();
    const paneRows = [...doc.querySelectorAll('[role="option"]')];
    expect(paneRows).toHaveLength(3);
    expect(paneRows.some((r) => r.textContent.includes('了解 codex-acp 用途'))).toBe(true);
    expect(paneRows.some((r) => r.textContent.includes('日志观察'))).toBe(true);
    expect(paneRows.some((r) => r.textContent.includes('nvtop'))).toBe(true);

    // Click 'hosts' tab: falls back cleanly to Store servers when Blocks.hosts is absent
    const hostsTab = tablist.querySelector('[data-category="hosts"]');
    hostsTab.click();
    const hostRows = [...doc.querySelectorAll('[role="option"]')];
    expect(hostRows).toHaveLength(2);
    expect(hostRows[0].textContent).toContain('本机');
    expect(hostRows[1].textContent).toContain('算力节点');

    // Query preserved when switching category via Alt+ArrowLeft / clicking tab
    const input = search(win, doc, 'Git');
    tablist.querySelector('[data-category="commands"]').click();
    expect(input.value).toBe('Git');
    const cmdRows = [...doc.querySelectorAll('[role="option"]')];
    expect(cmdRows).toHaveLength(1);
    expect(cmdRows[0].textContent).toContain('打开 Git');

    // Switching away from pending 'files' cancels stale fileIndex resolution
    search(win, doc, '');
    tablist.querySelector('[data-category="files"]').click();
    expect(doc.querySelector('.cmd-palette-loading')).not.toBeNull();
    tablist.querySelector('[data-category="windows"]').click();
    resolveFiles({ root: '/repo', files: ['late.js'], truncated: false, open: vi.fn() });
    await new Promise((r) => setTimeout(r, 0));
    const winRows = [...doc.querySelectorAll('[role="option"]')];
    expect(winRows.some((r) => r.textContent.includes('主工作台'))).toBe(true);
    expect(winRows.some((r) => r.textContent.includes('late.js'))).toBe(false);

    // ArrowRight on empty input moves from 'windows' -> 'panes'
    key(win, input, 'ArrowRight');
    expect(panesTab.getAttribute('aria-selected')).toBe('true');

    // Backspace on empty input returns to 'all'
    key(win, input, 'Backspace');
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    // Leading '>' prefix syncs active tab to 'commands' AND displays mode chip
    search(win, doc, '>');
    expect(tablist.querySelector('[data-category="commands"]').getAttribute('aria-selected')).toBe('true');
    expect(doc.querySelector('.cmd-palette-mode').hidden).toBe(false);

    // Selecting a pane from 'panes' tab routes directly to its paneId
    tablist.querySelector('[data-category="panes"]').click();
    const logPane = [...doc.querySelectorAll('[role="option"]')].find((r) => r.textContent.includes('日志观察'));
    logPane.click();
    expect(goSpy).toHaveBeenCalledWith({
      name: 'terminal',
      params: { serverId: 'local', sessionId: '$0', windowId: '@1', paneId: '%2' },
    });
    expect(win.fetch).not.toHaveBeenCalled();
  });

  it('surfaces one-way ?lookup and !command handoff rows in all mode when ScratchDrawer is present without breaking > / / @ modes', () => {
    const { win, doc, palette } = setup();
    win.eval(router);
    win.eval(store);
    win.Store.setServers([{ id: 'local', name: '本机' }]);
    win.Store.setWorkspace('local', {
      sessions: [{ id: '$0', name: 'work', windows: [{ id: '@1', name: 'main', panes: [{ id: '%1', command: 'zsh' }] }] }],
    });
    win.ScratchDrawer = {
      openLookup: vi.fn(),
      runCommand: vi.fn(),
    };

    palette.open(doc.getElementById('opener'));

    // Empty query does not surface handoff rows
    expect([...doc.querySelectorAll('[role="option"]')].some((r) => r.textContent.includes('下拉抽屉'))).toBe(false);

    // '?' alone or whitespace does not surface handoff row
    search(win, doc, '?');
    expect([...doc.querySelectorAll('[role="option"]')].some((r) => r.textContent.includes('在下拉抽屉速查'))).toBe(false);
    search(win, doc, '?   ');
    expect([...doc.querySelectorAll('[role="option"]')].some((r) => r.textContent.includes('在下拉抽屉速查'))).toBe(false);

    // '?ephemeral' surfaces handoff row first and Enter invokes openLookup('ephemeral')
    const input = search(win, doc, '?ephemeral');
    const firstLookup = doc.querySelector('[role="option"]');
    expect(firstLookup).not.toBeNull();
    expect(firstLookup.textContent).toContain('在下拉抽屉速查：ephemeral');
    key(win, input, 'Enter');
    expect(win.ScratchDrawer.openLookup).toHaveBeenCalledWith('ephemeral');
    expect(palette.isOpen()).toBe(false);

    // '!git status' surfaces handoff row first and Enter invokes runCommand('git status')
    palette.open(doc.getElementById('opener'));
    const input2 = search(win, doc, '!git status');
    const firstRun = doc.querySelector('[role="option"]');
    expect(firstRun).not.toBeNull();
    expect(firstRun.textContent).toContain('在下拉抽屉运行：git status');
    key(win, input2, 'Enter');
    expect(win.ScratchDrawer.runCommand).toHaveBeenCalledWith('git status');
    expect(palette.isOpen()).toBe(false);

    // '>' mode does NOT surface ? / ! handoff rows
    palette.open(doc.getElementById('opener'));
    search(win, doc, '>');
    search(win, doc, '?ephemeral');
    expect([...doc.querySelectorAll('[role="option"]')].some((r) => r.textContent.includes('在下拉抽屉速查'))).toBe(false);
    palette.close();
  });
});
