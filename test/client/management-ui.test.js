import { it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

it('offers unified agent-docs card (4 paired + 2 skill-only) and anymux card with outdated/conflict handling', async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  let installed = false;
  let anymuxCodexStatus = 'outdated';
  win.AppShell = { escape: String, toast: vi.fn() };
  win.Api = {
    get: vi.fn(async (path) => path === '/api/plugins' ? { plugins: [] } : {
      runtime: { path: '/managed/tmux' },
      instructions: ['codex', 'claude', 'qoder', 'dsh'].map((target) => ({
        target,
        path: '/rules/' + target,
        status: installed ? 'managed' : 'not_installed',
      })),
      skills: [
        ...['universal', 'codex', 'claude', 'qoder', 'dsh', 'gemini'].map((target) => ({
          name: 'agent-docs',
          target,
          path: '/skills/' + target + '/agent-docs',
          status: installed ? 'managed' : 'not_installed',
        })),
        ...['universal', 'codex', 'claude', 'qoder', 'dsh', 'gemini'].map((target) => ({
          name: 'anymux',
          target,
          path: '/skills/' + target + '/anymux',
          status: target === 'codex' ? anymuxCodexStatus : 'not_installed',
        })),
      ],
    }),
    post: vi.fn(async (path) => {
      if (path.startsWith('/api/managed-resources/skills/agent-docs/')) installed = true;
      if (path === '/api/managed-resources/skills/anymux/codex/install') anymuxCodexStatus = 'managed';
    }),
  };
  loadSlots(win);
  const root = win.document.getElementById('root');
  await win.ManagementPage.mount(root);

  // Only the two unified skill cards appear (no standalone presentation card) and no redundant intro blurb
  expect(root.querySelector('.intro p')).toBeNull();
  expect(root.textContent).toContain('Agent 文档分窗与主题适配');
  expect(root.textContent).toContain('AnyMux 技能');
  expect(root.textContent).not.toContain('信息呈现网页');

  // The tmux and the skills panels share one read.
  const reads = () => win.Api.get.mock.calls.filter(([path]) => path === '/api/managed-resources').length;
  expect(reads()).toBe(1);

  // Paired bulk action triggers /skills/agent-docs/all/install then /instructions/all/install
  const docsAllBtn = root.querySelector('[data-name="agent-docs"][data-target="all"][data-managed="docs-install"]');
  expect(docsAllBtn).not.toBeNull();
  docsAllBtn.click();
  await vi.waitFor(() => expect(root.querySelector('[data-name="agent-docs"][data-target="all"]').textContent).toBe('从全部 Agent 移除'));
  expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/skills/agent-docs/all/install');
  expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/instructions/all/install');

  // Outdated skill button renders 更新 (not disabled) and posts skill-install
  const outdatedBtn = root.querySelector('[data-name="anymux"][data-target="codex"][data-managed="skill-install"]');
  expect(outdatedBtn.textContent).toBe('更新');
  expect(outdatedBtn.disabled).toBe(false);
  outdatedBtn.click();
  await vi.waitFor(() => expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/skills/anymux/codex/install'));

  // Failure refreshes real state back onto page
  win.Api.post.mockImplementation(async () => { installed = false; throw new Error('Filesystem unavailable'); });
  root.querySelector('[data-name="agent-docs"][data-target="all"]').click();
  await vi.waitFor(() => expect(root.querySelector('#managed-feedback').textContent).toBe('Filesystem unavailable'));
  expect(root.querySelector('[data-name="agent-docs"][data-target="all"]').textContent).toBe('为全部 Agent 安装 / 更新');
  dom.window.close();
});

it('shows packaged runtime capabilities without local builds, and sends tmux settings to the session page', async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  win.AppShell = { escape: value => String(value ?? ''), toast: vi.fn() };
  win.Router = { serialize: (route) => '#/servers/' + route.params.serverId + '/' + route.params.section };
  win.Api = { get: vi.fn(async path => path === '/api/plugins' ? { plugins: [] } : {
    runtime: { path: '/desktop/runtime/bin/tmux', version: 'tmux bundled', available: true, packaged: true, buildSupported: false, rollbackSupported: false },
    tmuxConfig: { path: '/desktop/tmux.conf', extraLines: 0, linkSupported: false, backupDirectory: '/desktop/backups' }, skills: [],
  }) };
  loadSlots(win);
  await win.ManagementPage.mount(win.document.getElementById('root'));
  expect(win.document.querySelector('[data-managed="build"]')).toBeNull();
  expect(win.document.querySelector('[data-managed="rollback"]')).toBeNull();
  // tmux.conf is no longer edited as raw text here.
  expect(win.document.querySelector('textarea')).toBeNull();
  expect(win.document.querySelector('[data-route="#/servers/local/sessions"]')).not.toBeNull();
  dom.window.close();
});

it('installs a plugin from the management page and disables buttons for conflicting canonical skills', async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  let installed = false;
  win.AppShell = { escape: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), toast: vi.fn() };
  win.Api = {
    get: vi.fn(async (path) => path === '/api/plugins' ? { plugins: [{ id: 'tmux-agent', name: 'Tmux Agent', version: '0.1.0', description: 'test', installed, enabled: installed }] } : {
      runtime: { path: '/managed/tmux', available: false },
      tmuxConfig: { path: '/managed/tmux.conf', content: 'set -g exit-empty off\n', backupDirectory: '/backups' },
      instructions: [{ target: 'codex', path: '/rules/codex', status: 'not_installed' }],
      skills: [
        { name: 'anymux', target: 'codex', path: '/skills/anymux', status: 'conflict' },
        { name: 'agent-docs', target: 'codex', path: '/skills/agent-docs', status: 'conflict' },
      ],
    }),
    post: vi.fn(async () => { installed = true; return { installed: true }; }),
  };
  loadSlots(win);
  const root = win.document.getElementById('root');
  await win.ManagementPage.mount(root);
  expect(root.querySelector('[data-managed="plugin-install"]').disabled).toBeFalsy();
  expect(root.querySelector('[data-name="anymux"][data-target="codex"]').disabled).toBe(true);
  expect(root.querySelector('[data-name="anymux"][data-target="all"]').disabled).toBe(true);
  expect(root.querySelector('[data-name="agent-docs"][data-target="codex"]').disabled).toBe(true);
  expect(root.querySelector('[data-name="agent-docs"][data-target="all"]').disabled).toBe(true);
  root.querySelector('[data-managed="plugin-install"]').click();
  await vi.waitFor(() => expect(root.querySelector('[data-managed="plugin-disable"]')).not.toBeNull());
  expect(win.Api.post).toHaveBeenCalledWith('/api/plugins/tmux-agent/install');
  expect(root.textContent).toContain('已启用');
  dom.window.close();
});

it('renders managed agent hook controls, toggles auto-install setting, and syncs per-agent hooks', async () => {
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  let autoInstall = true;
  let claudeState = 'not_installed';
  win.AppShell = { escape: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), toast: vi.fn() };
  win.Api = {
    get: vi.fn(async (path) => path === '/api/plugins' ? { plugins: [] } : {
      runtime: { path: '/managed/tmux', available: true },
      skills: [],
      instructions: [],
      agentHooks: {
        autoInstall,
        scriptPath: '/data/anymux/agent-hooks/agent-event-router.mjs',
        agents: [
          { agent: 'claude', label: 'Claude Code', cliFound: true, cliPath: '/opt/homebrew/bin/claude', configPath: '/home/.claude/settings.json', state: claudeState, installedEvents: claudeState === 'installed' ? 11 : 0, totalEvents: 11 },
          { agent: 'gemini', label: 'Gemini CLI', cliFound: false, cliPath: null, configPath: '/home/.gemini/settings.json', state: 'not_installed', installedEvents: 0, totalEvents: 7 },
        ],
      },
    }),
    post: vi.fn(async (path, body) => {
      if (path === '/api/managed-resources/hooks/settings') autoInstall = Boolean(body.autoInstall);
      if (path === '/api/managed-resources/hooks/claude/install') claudeState = 'installed';
      if (path === '/api/managed-resources/hooks/claude/uninstall') claudeState = 'not_installed';
      return {};
    }),
  };
  loadSlots(win);
  const root = win.document.getElementById('root');
  await win.ManagementPage.mount(root);

  expect(root.textContent).toContain('Agent 状态 Hook（自动托管）');
  expect(root.textContent).toContain('/data/anymux/agent-hooks/agent-event-router.mjs');
  expect(root.querySelector('[data-hook-target="claude"]').textContent).toBe('安装');

  root.querySelector('[data-hook-target="claude"]').click();
  await vi.waitFor(() => expect(root.querySelector('[data-hook-target="claude"]').textContent).toBe('移除'));
  expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/hooks/claude/install');

  const toggle = root.querySelector('input[data-managed="hooks-auto"]');
  toggle.checked = false;
  toggle.dispatchEvent(new win.Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(win.Api.post).toHaveBeenCalledWith('/api/managed-resources/hooks/settings', { autoInstall: false }));
  expect(root.querySelector('input[data-managed="hooks-auto"]').checked).toBe(false);
  dom.window.close();
});
