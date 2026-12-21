import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const source = readFileSync('plugins/ssh-manager/client/js/ssh-manager.js', 'utf8');
describe('SSH manager interactions', () => {
  let dom, window, document, api, rows;
  const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const click = async selector => { document.querySelector(selector).click(); await tick(); };
  const fill = async (name, value) => {
    const input = document.querySelector(`[name="${name}"]`);
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
  };
  beforeEach(async () => {
    dom = new JSDOM('<main id="content"></main>', { runScripts: 'outside-only', url: 'http://localhost' });
    window = dom.window; document = window.document;
    window.state = { sessions: [] };
    rows = { connections: [{ id: 'c1', label: 'Build host', group: 'Development', host: 'example.test', port: 22, username: 'tester', keychainId: 'k1' }], keychains: [{ id: 'k1', label: 'Dev account', username: 'tester', usedBy: 1 }] };
    api = window.api = { get: vi.fn(async () => ({ data: structuredClone(rows) })),
      post: vi.fn(async path => ({ data: path.endsWith('/connect') ? { session: 'ssh-test', window: 0, pane: '%1' } : { id: 'k1', label: 'Dev account', username: 'tester', password: 'fixture-secret' } })),
      put: vi.fn(async () => ({ data: {} })), delete: vi.fn(async () => ({ data: null })) };
    window.navigate = vi.fn();
    window.eval(source);
    await window.SshManager.render(document.querySelector('#content'));
    await tick();
  });
  afterEach(() => { window.SshManager.cleanup(); dom.window.close(); });

  it('keeps a failed load distinct from an empty store across tabs and searches', async () => {
    api.get.mockRejectedValue(Object.assign(new Error('GET /api/ssh failed: 404'), { status: 404 }));
    await window.SshManager.render(document.querySelector('#content'));
    await click('[data-tab="keychains"]');
    await fill('search', 'account');
    expect(document.querySelector('.ssh-count').textContent).toContain('未加载');
    expect(document.querySelector('.ssh-status').textContent).toContain('重启');
    expect(document.querySelector('.ssh-status').textContent).toContain('404');
    expect(document.querySelector('.ssh-empty')).toBeNull();
    expect(document.querySelector('[data-action="retry"]')).not.toBeNull();
    expect(document.querySelector('[data-action="add"]').disabled).toBe(true);
    await click('[data-action="retry"]');
    expect(document.querySelector('.ssh-status').textContent).toContain('重启');
    expect(document.querySelector('[data-action="retry"]').disabled).toBe(false);
  });

  it('clears the previous read error after a successful retry', async () => {
    api.get.mockRejectedValueOnce(new Error('Network unavailable'));
    await window.SshManager.render(document.querySelector('#content'));
    expect(document.querySelector('.ssh-status').textContent).toContain('Network unavailable');
    await click('[data-action="retry"]');
    expect(document.querySelector('.ssh-status').textContent).toBe('');
    expect(document.querySelector('.ssh-status').classList.contains('ssh-error')).toBe(false);
    expect(document.querySelector('.ssh-count').textContent).toBe('1 connections · 1 keychains');
    expect(document.querySelector('[data-action="add"]').disabled).toBe(false);
    expect(document.querySelector('[data-action="retry"]')).toBeNull();
    expect(document.querySelector('.ssh-connection').textContent).toContain('Build host');
  });

  it('does not show an empty store while the first read is pending', async () => {
    let resolve;
    api.get.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const rendering = window.SshManager.render(document.querySelector('#content'));
    await click('[data-tab="keychains"]');
    expect(document.querySelector('.ssh-count').textContent).toContain('正在读取');
    expect(document.querySelector('.ssh-empty')).toBeNull();
    resolve({ data: structuredClone(rows) });
    await rendering;
    expect(document.querySelector('.ssh-keychain').textContent).toContain('Dev account');
  });

  it('shows grouped, collapsible connections and filters host, account and group', async () => {
    expect(document.querySelector('details').open).toBe(true);
    expect(document.body.textContent).toContain('Build host');
    await fill('search', 'not-found');
    expect(document.querySelectorAll('.ssh-connection')).toHaveLength(0);
    await fill('search', 'development');
    expect(document.querySelectorAll('.ssh-connection')).toHaveLength(1);
  });
  it('requires two clicks on the same Delete button', async () => {
    await click('[data-action="delete-connection"]');
    expect(api.delete).not.toHaveBeenCalled();
    expect(document.querySelector('[data-action="delete-connection"]').textContent).toContain('确认');
    await click('[data-action="delete-connection"]');
    expect(api.delete).toHaveBeenCalledWith('/api/ssh/connections/c1');
  });
  it('fills a selected keychain, saves it immediately, and references it in a connection', async () => {
    await click('[data-action="add"]');
    await fill('label', 'New host'); await fill('host', 'new.example.test');
    await fill('keychainLabel', 'Dev account');
    expect(document.querySelector('[name="username"]').value).toBe('tester');
    expect(document.querySelector('[name="password"]').value).toBe('fixture-secret');
    await fill('password', 'updated-secret');
    await click('[data-action="save-keychain"]');
    expect(api.put).toHaveBeenCalledWith('/api/ssh/keychains/k1', { label: 'Dev account', username: 'tester', password: 'updated-secret' });
    await click('[data-action="save"]');
    const payload = api.post.mock.calls.find(([path]) => path === '/api/ssh/connections')[1];
    expect(payload.keychainId).toBe('k1');
    expect(payload).not.toHaveProperty('password');
  });
  it('shows full-width keychain rows and requires keychain delete confirmation', async () => {
    await click('[data-tab="keychains"]');
    expect(document.querySelector('.ssh-keychains')).not.toBeNull();
    await click('[data-action="delete-keychain"]');
    expect(api.delete).not.toHaveBeenCalled();
    await click('[data-action="delete-keychain"]');
    expect(api.delete).toHaveBeenCalledWith('/api/ssh/keychains/k1');
  });
  it('opens returned SSH session in the existing terminal view', async () => {
    await click('[data-action="connect"]');
    expect(window.navigate).toHaveBeenCalledWith('terminal', { currentSession: 'ssh-test', currentWindow: 0, currentPane: '%1' });
    expect(window.state.sessions).toEqual([{ name: 'ssh-test', sshGroup: 'Development', windows: 1 }]);
  });
  it('escapes user-provided labels as text', async () => {
    rows.connections[0].label = '<img src=x onerror=alert(1)>';
    await window.SshManager.render(document.querySelector('#content'));
    expect(document.querySelector('.ssh-connection img')).toBeNull();
    expect(document.body.textContent).toContain('<img src=x onerror=alert(1)>');
  });
  it('keeps form values on API errors and allows retry', async () => {
    await click('[data-action="add"]');
    await fill('label', 'Unsaved'); await fill('host', 'example.test'); await fill('username', 'tester');
    api.post.mockRejectedValueOnce(new Error('Save failed'));
    await click('[data-action="save"]');
    expect(document.querySelector('[name="label"]').value).toBe('Unsaved');
    expect(document.querySelector('[data-action="save"]').disabled).toBe(false);
    expect(document.querySelector('[role="alert"]').textContent).toContain('Save failed');
  });
  it('removes credential fields when navigating away', async () => {
    await click('[data-action="add"]'); await fill('keychainLabel', 'Dev account');
    window.SshManager.cleanup();
    expect(document.querySelector('[name="password"]')).toBeNull();
  });

  it('releases fields when a pending keychain lookup is replaced with a new label', async () => {
    await click('[data-action="add"]');
    let resolve;
    api.post.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await fill('keychainLabel', 'Dev account');
    await fill('keychainLabel', 'New account');
    expect(document.querySelector('[name="username"]').readOnly).toBe(false);
    await fill('username', 'new-user');
    resolve({ data: { id: 'k1', username: 'old-user', password: 'stale' } });
    await tick();
    expect(document.querySelector('[name="username"]').value).toBe('new-user');
  });

  it('does not drop edited credentials on a referenced connection', async () => {
    await click('[data-action="add"]');
    await fill('label', 'New'); await fill('host', 'new.example.test');
    await fill('keychainLabel', 'Dev account'); await fill('password', 'edited');
    await click('[data-action="save"]');
    expect(api.post.mock.calls.filter(([path]) => path === '/api/ssh/connections')).toHaveLength(0);
    expect(document.querySelector('[role="alert"]').textContent).toContain('Save keychain');
  });

  it('creates a keychain immediately even if the connection form is canceled', async () => {
    await click('[data-action="add"]');
    await fill('keychainLabel', 'New account'); await fill('username', 'new-user');
    await click('[data-action="save-keychain"]');
    expect(api.post).toHaveBeenCalledWith('/api/ssh/keychains', { label: 'New account', username: 'new-user', password: '' });
    await click('[data-action="cancel"]');
    await click('[data-tab="keychains"]');
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('opens import and export dialogs with replacement confirmation and portable default path', async () => {
    await click('[data-action="export"]');
    expect(document.querySelector('[name="path"]').value).toBe('~/.ssh/ssh-store-export.json.aes');
    await click('[data-action="cancel"]');
    await click('[data-action="import"]');
    expect(document.querySelector('[name="replace"]').required).toBe(true);
    expect(document.querySelector('[name="file"]').type).toBe('file');
    expect(document.querySelector('[name="migrationPassword"]').required).toBe(false);
    expect(document.querySelector('[role="dialog"]').textContent).toContain('.warp/ssh/ssh-store.json.aes');
  });

  it('edits keychain credentials and restores hidden passwords by default', async () => {
    await click('[data-tab="keychains"]'); await click('[data-action="edit-keychain"]');
    expect(document.querySelector('[name="password"]').type).toBe('password');
    await click('[data-action="show-password"]');
    expect(document.querySelector('[name="password"]').type).toBe('text');
    await fill('username', 'changed'); await click('[data-action="save"]');
    expect(api.put).toHaveBeenCalledWith('/api/ssh/keychains/k1', { label: 'Dev account', username: 'changed', password: 'fixture-secret' });
  });

  it('does not reopen a stale editor after switching tabs', async () => {
    let resolve;
    api.post.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await click('[data-action="edit-connection"]');
    await click('[data-tab="keychains"]');
    resolve({ data: { ...rows.connections[0], password: 'fixture-secret' } });
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('exports the requested path and reports success', async () => {
    await click('[data-action="export"]');
    await fill('migrationPassword', 'test-migration');
    api.post.mockResolvedValueOnce({ data: { path: '~/.ssh/ssh-store-export.json.aes' } });
    await click('[data-action="save"]');
    expect(api.post).toHaveBeenCalledWith('/api/ssh/export', { path: '~/.ssh/ssh-store-export.json.aes', password: 'test-migration' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('.ssh-status').textContent).toContain('备份已保存');
  });

  it('keeps the import form on failure and preserves the current list', async () => {
    await click('[data-action="import"]');
    await fill('migrationPassword', 'incorrect');
    Object.defineProperty(document.querySelector('[name="file"]'), 'files', { value: [{ size: 20, text: async () => 'encrypted-fixture' }] });
    document.querySelector('[name="replace"]').checked = true;
    api.post.mockRejectedValueOnce(new Error('迁移密码错误'));
    document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(api.post).toHaveBeenCalledWith('/api/ssh/import', { backup: 'encrypted-fixture', password: 'incorrect', replace: true });
    expect(document.querySelector('[role="alert"]').textContent).toContain('迁移密码错误');
    expect(document.querySelector('.ssh-connection').textContent).toContain('Build host');
  });
});
