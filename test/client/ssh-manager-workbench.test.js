import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { parseSessions } from '../../lib/tmux.js';
import { sshGroupSessionName } from '../../lib/ssh-group.js';
import { TmuxProvider } from '../../lib/workspace/tmux-provider.js';
import { indexSource } from '../helpers/pages.js';

const windows = [];
const source = path => readFileSync(path, 'utf8');
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture() {
  const dom = new JSDOM('<div class="seam-pane"><textarea></textarea></div>', { url: 'https://panel.test/', runScripts: 'outside-only' });
  const window = dom.window;
  windows.push(window);
  window.Router = { current: () => ({ name: 'workbench' }) };
  window.AppShell = { toast: vi.fn() };
  const context = { key: 'same-window', serverId: 'remote', windowId: '@3', paneId: '%9' };
  window.Workbench = { currentContext: () => context, focusedContext: vi.fn(async () => ({ ...context })),
    split: vi.fn(async () => ({})), closePane: vi.fn(async () => ({})) };
  window.Api = { workspaceUrl: (id, path) => `/n/${id}/api/workspace${path}`,
    get: vi.fn(async () => ({ panes: [{ id: '%8' }, { id: '%9' }] })) };
  window.eval(source('plugins/ssh-manager/client/js/pane-shortcuts.js'));
  const press = (key, extra = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true, ...extra });
    window.document.querySelector('textarea').dispatchEvent(event);
    return event;
  };
  return { window, context, press };
}
afterEach(() => windows.splice(0).forEach(window => window.close()));

describe('local features on the plugin workbench', () => {
  it('keeps SSH in the main navigation immediately after Terminal on desktop and mobile', () => {
    const dom = new JSDOM(indexSource());
    for (const selector of ['.sidebar-footer', '.mobile-dock']) {
      const routes = [...dom.window.document.querySelectorAll(selector + ' > button')].map(button => button.dataset.route);
      expect(routes.slice(0, 2)).toEqual(['#/terminal/local', '#/ssh']);
    }
    dom.window.close();
  });

  it('never relays local SSH credentials to the server in view', () => {
    const { window } = fixture();
    window.TerminalTarget = { serverId: 'remote' };
    window.eval(source('plugins/ui/client/js/api.js'));
    expect(window.Api.activeUrl('/api/ssh/connections')).toBe('/api/ssh/connections');
    window.eval(source('plugins/ui/client/js/router.js'));
    expect(window.Router.parse('#/ssh')).toEqual({ name: 'ssh', params: {} });
    expect(window.Router.serialize({ name: 'ssh' })).toBe('#/ssh');
  });

  it('splits the current workbench in both directions without an intermediate label dialog', async () => {
    const { window, press } = fixture();
    expect(press('d').defaultPrevented).toBe(true);
    await tick();
    press('D', { shiftKey: true });
    await tick();
    expect(window.Workbench.split.mock.calls).toEqual([
      ['horizontal', null, { label: '' }], ['vertical', null, { label: '' }],
    ]);
  });

  it('closes the focused pane on the owning node and protects the last pane', async () => {
    const { window, press } = fixture();
    press('X', { shiftKey: true });
    await tick();
    expect(window.Api.get).toHaveBeenCalledWith('/n/remote/api/workspace/windows/%403/panes');
    expect(window.Workbench.closePane).toHaveBeenCalledWith('%9');
    window.Workbench.closePane.mockClear();
    window.Api.get.mockResolvedValue({ panes: [{ id: '%9' }] });
    press('X', { shiftKey: true });
    await tick();
    expect(window.Workbench.closePane).not.toHaveBeenCalled();
  });

  it('ignores close results after switching focus to another window', async () => {
    const { window, context, press } = fixture();
    let resolve;
    window.Api.get = () => new Promise(done => { resolve = done; });
    press('X', { shiftKey: true });
    await tick();
    context.key = 'another-window';
    resolve({ panes: [{ id: '%8' }, { id: '%9' }] });
    await tick();
    expect(window.Workbench.closePane).not.toHaveBeenCalled();
  });

  it('keeps group display names separate from encoded tmux targets in both workspace read paths', async () => {
    const name = sshGroupSessionName('生产 | #(literal)');
    expect(parseSessions(`${name}|2|1|123`)[0]).toMatchObject({ name, sshGroup: '生产 | #(literal)' });
    const tmux = { listSessions: async () => [{ id: '$3', name, windows: 0 }], listWindows: async () => [],
      readSnapshot: async () => ({ instanceId: '1:2', sessions: [{ id: '$3', name, windows: 0, windowList: [] }] }) };
    const provider = new TmuxProvider({ tmux });
    for (const sessions of [await provider.getTree(), (await provider.readSnapshot()).sessions]) {
      expect(sessions[0]).toMatchObject({ id: '$3', name, sshGroup: '生产 | #(literal)' });
    }
  });
});
