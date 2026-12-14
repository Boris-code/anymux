import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

describe('managed-resources destructive confirmations', () => {
  it('requires confirmation before 回退上一版本, 从全部 Agent 移除, and 全部移除 (hooks)', async () => {
    dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
    const win = dom.window;
    win.AppShell = { escape: (v) => String(v ?? ''), toast: vi.fn() };
    win.showConfirm = vi.fn().mockResolvedValue(false);
    win.Api = {
      get: vi.fn(async (path) => {
        if (path === '/api/plugins') return { plugins: [] };
        return {
          runtime: { path: '/managed/tmux', version: '3.5a', available: true, rollbackSupported: true, hasPrevious: true },
          instructions: ['codex', 'claude', 'qoder', 'dsh'].map((target) => ({
            target, path: '/rules/' + target, status: 'managed',
          })),
          skills: [
            ...['universal', 'codex', 'claude', 'qoder', 'dsh', 'gemini'].map((target) => ({
              name: 'agent-docs', target, path: '/skills/' + target + '/agent-docs', status: 'managed',
            })),
            ...['universal', 'codex', 'claude', 'qoder', 'dsh', 'gemini'].map((target) => ({
              name: 'anymux', target, path: '/skills/' + target + '/anymux', status: 'managed',
            })),
          ],
          agentHooks: {
            autoInstall: true,
            scriptPath: '~/.anymux/hooks/route.sh',
            agents: [
              { agent: 'claude', label: 'Claude', state: 'installed', cliFound: true, configPath: '~/.claude/settings.json' },
              { agent: 'codex', label: 'Codex', state: 'installed', cliFound: true, configPath: '~/.codex/config.toml' },
            ],
          },
        };
      }),
      post: vi.fn(async () => ({})),
    };
    loadSlots(win);
    const root = win.document.getElementById('root');
    await win.ManagementPage.mount(root);

    // 1. 回退上一版本
    const rollbackBtn = root.querySelector('[data-managed="rollback"]');
    expect(rollbackBtn).not.toBeNull();
    rollbackBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(win.showConfirm).toHaveBeenCalledTimes(1);
    expect(win.Api.post).not.toHaveBeenCalled();

    // 2. 从全部 Agent 移除 (agent-docs)
    const docsRemoveBtn = root.querySelector('[data-name="agent-docs"][data-target="all"][data-managed="docs-uninstall"]');
    expect(docsRemoveBtn).not.toBeNull();
    docsRemoveBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(win.showConfirm).toHaveBeenCalledTimes(2);
    expect(win.Api.post).not.toHaveBeenCalled();

    // 3. 全部移除 (hooks)
    const hooksRemoveBtn = root.querySelector('[data-managed="hooks-uninstall"][data-hook-target="all"]');
    expect(hooksRemoveBtn).not.toBeNull();
    hooksRemoveBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(win.showConfirm).toHaveBeenCalledTimes(3);
    expect(win.Api.post).not.toHaveBeenCalled();

    // When confirmed, rollback proceeds cleanly
    win.showConfirm.mockResolvedValueOnce(true);
    rollbackBtn.click();
    await vi.waitFor(() => expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/tmux/rollback'));
  });
});
