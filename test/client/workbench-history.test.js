import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { openHistory } from '../../plugins/workbench/client/history.js';

const target = { serverId: 'dev', instanceId: '42:123', sessionId: '$1', windowId: '@7', paneId: '%8' };

function fixture() {
  const dom = new JSDOM('<button id="opener">history</button>', { url: 'https://panel.test' });
  const win = dom.window;
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new win.Event('close')); };
  const reply = (before = 1000) => ({ ...target, lines: ['older line', 'newer line'], total: 1000, before, nextBefore: before - 2 || null });
  win.Api = { nodeUrl: (serverId, path) => '/n/' + serverId + path, get: vi.fn(async () => reply()) };
  return { win, reply, close: () => win.close() };
}

describe('independent retained history reader', () => {
  it('pins its source, pages older records and never writes the main terminal', async () => {
    const f = fixture();
    const input = { ...target };
    const reader = openHistory(f.win, input, { title: 'Build' });
    input.paneId = '%99';
    await reader.ready;
    expect(f.win.Api.get.mock.calls[0][0]).toBe('/n/dev/api/workbench/panes/%258/history?instanceId=42%3A123&sessionId=%241&windowId=%407&limit=500');
    expect(reader.dialog.querySelector('pre').textContent).toBe('older line\nnewer line');
    f.win.Api.get.mockResolvedValueOnce(f.reply(998));
    await reader.loadEarlier();
    expect(f.win.Api.get.mock.calls[1][0]).toContain('before=998');
    expect(reader.target.paneId).toBe('%8');
    expect(reader.dialog.getAttribute('aria-label')).toBe('Build的更多历史');
    expect(reader.dialog.querySelector('.wb-history-header strong').textContent).toBe('Build · 更多历史');
    expect(reader.dialog.querySelector('.wb-history-hint')).toBeNull();
    expect(reader.dialog.querySelector('.wb-history-status').textContent).toBe('997–998 / 1000 行');
    reader.close(); expect(reader.dialog.isConnected).toBe(false); f.close();
  });

  it('does not apply a stale response after closing and retains an existing page on failure', async () => {
    const f = fixture();
    const reader = openHistory(f.win, target); await reader.ready;
    f.win.Api.get.mockRejectedValueOnce(new Error('offline'));
    await reader.loadEarlier();
    expect(reader.dialog.querySelector('pre').textContent).toContain('older line');
    expect(reader.dialog.textContent).toContain('offline');
    let finish;
    f.win.Api.get.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const request = reader.refresh(); reader.close(); finish(f.reply()); await request;
    expect(reader.dialog.isConnected).toBe(false); f.close();
  });

  it('closes via header close button, backdrop click, and Escape key without duplicate footer close button while centering the dialog', async () => {
    const css = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    expect(css).toMatch(/\.wb-history\s*\{[^}]*margin:\s*auto;/);

    // 1. Header close button & ignoring inside clicks (footer omits duplicate close)
    let f = fixture();
    let reader = openHistory(f.win, target, { title: 'Build' });
    await reader.ready;
    const footerButtons = [...reader.dialog.querySelectorAll('.wb-history-footer button')];
    expect(footerButtons.map((btn) => btn.textContent)).toEqual(['更早 500 行', '刷新最新']);
    reader.dialog.querySelector('.wb-history-content').dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
    expect(reader.dialog.isConnected).toBe(true);
    reader.dialog.querySelector('[aria-label="关闭历史"]').click();
    expect(reader.dialog.isConnected).toBe(false);
    f.close();

    // 2. Backdrop click (event.target === dialog)
    f = fixture();
    reader = openHistory(f.win, target);
    await reader.ready;
    reader.dialog.dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
    expect(reader.dialog.isConnected).toBe(false);
    f.close();

    // 3. Escape key fallback
    f = fixture();
    reader = openHistory(f.win, target);
    await reader.ready;
    reader.dialog.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(reader.dialog.isConnected).toBe(false);
    f.close();
  });

  it('supports one-click copy and inline search filter with clean Escape and pagination behavior', async () => {
    const f = fixture();
    const copied = [];
    f.win._copyToClipboard = vi.fn((text) => copied.push(text));
    const reader = openHistory(f.win, target, { title: 'Logs' });
    await reader.ready;

    const copyBtn = reader.dialog.querySelector('.wb-history-copy');
    const searchInput = reader.dialog.querySelector('.wb-history-search');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.disabled).toBe(false);
    expect(searchInput).not.toBeNull();

    // Filter narrows displayed lines and updates status
    searchInput.value = 'newer';
    searchInput.dispatchEvent(new f.win.Event('input', { bubbles: true }));
    expect(reader.dialog.querySelector('pre').textContent).toBe('newer line');
    expect(reader.dialog.querySelector('.wb-history-status').textContent).toBe('匹配 1 / 2 行');

    // One-click copy copies displayed filtered content
    copyBtn.click();
    expect(copied).toEqual(['newer line']);
    expect(copyBtn.textContent).toBe('已复制');

    // First Escape in search clears query without closing dialog
    searchInput.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(reader.dialog.isConnected).toBe(true);
    expect(searchInput.value).toBe('');
    expect(reader.dialog.querySelector('pre').textContent).toBe('older line\nnewer line');

    // Full copy copies entire page
    copyBtn.click();
    expect(copied.at(-1)).toBe('older line\nnewer line');

    reader.close();
    f.close();
  });
});
