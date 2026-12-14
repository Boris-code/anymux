import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

describe('panel-plugins destructive uninstall confirmation', () => {
  it('requires confirmation before uninstalling a plugin and aborts when cancelled', async () => {
    dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
    const win = dom.window;
    let installed = true;
    win.AppShell = { escape: (v) => String(v ?? ''), toast: vi.fn() };
    win.showConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    win.Api = {
      get: vi.fn(async (path) => {
        if (path === '/api/plugins') {
          return {
            plugins: [{
              id: 'demo-plugin',
              name: 'Demo Plugin',
              version: '1.0.0',
              source: 'installed',
              installed,
              enabled: installed,
              removable: true,
              capabilities: [],
            }],
          };
        }
        return { runtime: { path: '/usr/bin/tmux' }, skills: [], instructions: [] };
      }),
      post: vi.fn(async (path) => {
        if (path === '/api/plugins/demo-plugin/uninstall') installed = false;
        return {};
      }),
    };
    loadSlots(win);
    const root = win.document.getElementById('root');
    await win.ManagementPage.mount(root);

    const uninstallBtn = root.querySelector('[data-managed="plugin-uninstall"][data-id="demo-plugin"]');
    expect(uninstallBtn).not.toBeNull();

    // First click cancelled -> POST uninstall must NOT fire
    uninstallBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(win.showConfirm).toHaveBeenCalledTimes(1);
    expect(win.Api.post).not.toHaveBeenCalled();

    // Second click confirmed -> POST uninstall fires
    uninstallBtn.click();
    await vi.waitFor(() => expect(win.Api.post).toHaveBeenCalledWith('/api/plugins/demo-plugin/uninstall'));
    expect(win.showConfirm).toHaveBeenCalledTimes(2);
  });
});
