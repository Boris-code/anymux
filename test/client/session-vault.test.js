import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const blocksKitSrc = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');
const vaultSrc = readFileSync('plugins/session-vault/client/js/session-vault-ui.js', 'utf8');

let dom;
afterEach(() => {
  vi.useRealTimers();
  dom?.window.close();
  dom = null;
});

function bootSessionVault(getImpl) {
  dom = new JSDOM('<!doctype html><html><body><button id="opener">Open</button></body></html>', {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  loadSlots(win, { sections: false });
  win.Api = { activeServerId: () => 'local', nodeUrl: (_sid, p) => p };
  win.AppShell = { toast: vi.fn() };
  win.Blocks = {};
  win.eval(blocksKitSrc);
  win.Blocks.ui.client = () => ({
    get: getImpl,
    post: vi.fn(async () => ({})),
  });
  win.eval(vaultSrc);
  return { win, doc: win.document };
}

describe('session-vault-ui debounce, out-of-order seq guard & Tab focus trap', () => {
  it('debounces search input (200ms) and discards stale out-of-order responses via searchSeq', async () => {
    vi.useFakeTimers();
    const pending = [];
    const get = vi.fn((path, params) => {
      if (path === '/api/session-vault/search' || path === '/api/session-vault/sessions') {
        return new Promise((resolve) => { pending.push({ path, params, resolve }); });
      }
      return Promise.resolve({ totals: { sessions: 0 } });
    });

    const { win, doc } = bootSessionVault(get);
    const cmd = win.PanelSlots.commands.list().find((c) => c.id === 'session-vault');
    expect(cmd).toBeTruthy();
    cmd.run();

    // Initial empty search triggered on open
    expect(pending).toHaveLength(1);
    expect(pending[0].path).toBe('/api/session-vault/sessions');
    pending[0].resolve({ sessions: [{ id: 's0', title: 'Initial Session', provider: 'claude' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(doc.querySelector('.sv-list').textContent).toContain('Initial Session');

    // Type 'a' then 'ab' rapidly within 200ms -> only 1 debounced request fires
    const input = doc.querySelector('.sv-search');
    input.value = 'a';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    input.value = 'ab';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pending).toHaveLength(2);
    expect(pending[1].path).toBe('/api/session-vault/search');
    expect(pending[1].params.q).toBe('ab');

    // Now type 'abc' and fire immediately via Enter -> req #3 starts while req #2 is still in flight
    input.value = 'abc';
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(pending).toHaveLength(3);
    expect(pending[2].path).toBe('/api/session-vault/search');
    expect(pending[2].params.q).toBe('abc');

    // Newer req #3 resolves FIRST
    pending[2].resolve({ results: [{ id: 's3', title: 'Latest ABC Result', provider: 'codex' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(doc.querySelector('.sv-list').textContent).toContain('Latest ABC Result');

    // Stale req #2 resolves LATER -> must be discarded and NOT overwrite 'Latest ABC Result'
    pending[1].resolve({ results: [{ id: 's2', title: 'Stale AB Result', provider: 'claude' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(doc.querySelector('.sv-list').textContent).toContain('Latest ABC Result');
    expect(doc.querySelector('.sv-list').textContent).not.toContain('Stale AB Result');

    // Tab focus trap wraps inside modal dialog
    const modal = doc.querySelector('.sv-modal');
    const focusables = [...modal.querySelectorAll('button, input, select, [tabindex]')].filter((el) => !el.disabled && el.tabIndex !== -1);
    focusables[focusables.length - 1].focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(doc.activeElement).toBe(focusables[0]);
  });

  it('shows OpenCode summary count, refreshes summary on reindex, localizes transcript roles, and yields Escape to CommandPalette', async () => {
    let summaryCalls = 0;
    const get = vi.fn(async (path) => {
      if (path === '/api/session-vault/summary') {
        summaryCalls += 1;
        return {
          totalSessions: summaryCalls === 1 ? 3 : 5,
          totalInputTokens: 100,
          totalOutputTokens: 200,
          byProvider: {
            claude: { sessions: 1 },
            codex: { sessions: 1 },
            gemini: { sessions: 0 },
            opencode: { sessions: summaryCalls === 1 ? 1 : 3 },
          },
        };
      }
      if (path === '/api/session-vault/sessions') {
        return { sessions: [{ id: 'oc-1', title: 'OpenCode Task', provider: 'opencode', cwd: '/repo', updatedAt: Date.now() }] };
      }
      if (path === '/api/session-vault/sessions/opencode/oc-1') {
        return {
          session: { id: 'oc-1', title: 'OpenCode Task', provider: 'opencode', cwd: '/repo' },
          turns: [
            { role: 'user', text: 'check tests' },
            { role: 'assistant', text: 'all passing' },
          ],
        };
      }
      return {};
    });

    const { win, doc } = bootSessionVault(get);
    const cmd = win.PanelSlots.commands.list().find((c) => c.id === 'session-vault');
    cmd.run();
    await new Promise((r) => setTimeout(r, 15));

    // Search input has aria-label and summary includes OpenCode
    expect(doc.querySelector('.sv-search').getAttribute('aria-label')).toBeTruthy();
    expect(doc.querySelector('.sv-summary').textContent).toContain('OpenCode 1');

    // Selecting session renders localized [用户] and [助手]
    doc.querySelector('.sv-item').click();
    await new Promise((r) => setTimeout(r, 15));
    const detailText = doc.querySelector('.sv-detail').textContent;
    expect(detailText).toContain('[用户]');
    expect(detailText).toContain('[助手]');
    expect(detailText).not.toContain('[User]');
    expect(detailText).not.toContain('[Assistant]');

    // Reindex refreshes summary count
    const reindexBtn = doc.querySelector('[data-sv-reindex]');
    reindexBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(doc.querySelector('.sv-summary').textContent).toContain('OpenCode 3');

    // Escape yields while CommandPalette is open
    win.CommandPalette = { isOpen: () => true };
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.getElementById('sv-modal-backdrop')).not.toBeNull();
    win.CommandPalette = { isOpen: () => false };
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.getElementById('sv-modal-backdrop')).toBeNull();
  });
});
