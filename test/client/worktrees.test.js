import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const blocksKitSrc = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');
const worktreesSrc = readFileSync('plugins/worktrees/client/js/worktrees-ui.js', 'utf8');

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

describe('worktrees-ui modal browse-dir close & Tab focus trap', () => {
  it('traps Tab focus inside modal and closes modal when clicking 浏览目录', async () => {
    dom = new JSDOM('<!doctype html><html><body><button id="opener">Open</button></body></html>', {
      url: 'http://localhost/',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    const doc = win.document;
    loadSlots(win, { sections: false });
    win.Api = { activeServerId: () => 'local', nodeUrl: (_sid, p) => p };
    win.AppShell = { toast: vi.fn() };
    win.FilePreview = { openFile: vi.fn() };
    win.Blocks = {};
    win.eval(blocksKitSrc);
    win.Blocks.ui.currentContext = () => ({ serverId: 'local', paneId: '%1' });
    win.Blocks.ui.client = () => ({
      get: vi.fn(async () => ({
        repoRoot: '/repo',
        worktrees: [
          { path: '/repo', branch: 'main', isMain: true, dirty: false },
          { path: '/repo/.worktrees/feat', branch: 'feat', isMain: false, dirty: true },
        ],
      })),
      post: vi.fn(async () => ({})),
    });
    win.eval(worktreesSrc);

    const cmd = win.PanelSlots.commands.list().find((c) => c.id === 'worktrees');
    expect(cmd).toBeTruthy();
    cmd.run();
    await new Promise((r) => setTimeout(r, 10));

    const modal = doc.querySelector('.wt-modal');
    expect(modal).not.toBeNull();

    // Tab wraps within modal
    const focusables = [...modal.querySelectorAll('button, input, select, [tabindex]')].filter((el) => !el.disabled && el.tabIndex !== -1);
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[focusables.length - 1].focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(doc.activeElement).toBe(focusables[0]);

    // Clicking "浏览目录" opens FilePreview AND closes the worktrees modal
    const browseBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('浏览目录'));
    expect(browseBtn).toBeTruthy();
    browseBtn.click();
    expect(win.FilePreview.openFile).toHaveBeenCalledWith(
      '/repo',
      '%1',
      expect.objectContaining({ source: expect.objectContaining({ serverId: 'local', paneId: '%1' }) }),
    );
    expect(doc.querySelector('.wt-modal-overlay')).toBeNull();
  });

  it('yields Escape to open CommandPalette, exposes aria-label on branch input, and shows role="alert" retry on load error', async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    const doc = win.document;
    loadSlots(win, { sections: false });
    win.Api = { activeServerId: () => 'local', nodeUrl: (_sid, p) => p };
    win.AppShell = { toast: vi.fn() };
    win.Blocks = {};
    win.eval(blocksKitSrc);
    win.Blocks.ui.currentContext = () => ({ serverId: 'local', paneId: '%1' });
    let shouldFail = true;
    win.Blocks.ui.client = () => ({
      get: vi.fn(async () => {
        if (shouldFail) throw new Error('git unavailable');
        return { repoRoot: '/repo', worktrees: [{ path: '/repo', branch: 'main', isMain: true, dirty: false }] };
      }),
      post: vi.fn(async () => ({})),
    });
    win.eval(worktreesSrc);

    const cmd = win.PanelSlots.commands.list().find((c) => c.id === 'worktrees');
    cmd.run();
    await new Promise((r) => setTimeout(r, 10));

    // aria-label on input + role="alert" retry on error
    expect(doc.querySelector('.wt-input').getAttribute('aria-label')).toBeTruthy();
    const errEl = doc.querySelector('[data-wt-list] [role="alert"]');
    expect(errEl).not.toBeNull();
    shouldFail = false;
    errEl.querySelector('button').click();
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.querySelector('[data-wt-list] [role="alert"]')).toBeNull();

    // Escape yields while CommandPalette is open
    win.CommandPalette = { isOpen: () => true };
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.getElementById('wt-modal-backdrop')).not.toBeNull();

    // Escape closes once CommandPalette is closed
    win.CommandPalette = { isOpen: () => false };
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.getElementById('wt-modal-backdrop')).toBeNull();
  });
});
