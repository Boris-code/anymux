import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const blocksKitSrc = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');
const workspaceCommandsSrc = readFileSync('plugins/ui/client/js/workspace-commands.js', 'utf8');

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function bootWorkspaceCommands({ platform = 'Linux x86_64', userAgent = 'Mozilla/5.0 (X11; Linux x86_64)' } = {}) {
  dom = new JSDOM('<!doctype html><html><body><button id="opener">Open</button></body></html>', {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  Object.defineProperty(win.navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(win.navigator, 'userAgent', { value: userAgent, configurable: true });

  loadSlots(win, { sections: false });
  win.Api = { activeServerId: () => 'local', workspaceUrl: (_sid, p) => '/api/workspace' + p, post: vi.fn() };
  win.Router = { go: vi.fn() };
  win.BlockHost = { render: vi.fn(), closeFocused: vi.fn(), toggleFloatFocused: vi.fn(), toggleMaxFocused: vi.fn() };
  win.Blocks = {};
  win.eval(blocksKitSrc);

  // Register keyless plugin commands (worktrees, session-vault, automations, ports, orchestration)
  for (const id of ['worktrees', 'session-vault', 'automations', 'ports', 'orchestration']) {
    win.PanelSlots.commands.register({
      id,
      group: 'block',
      title: id + ' panel',
      icon: 'code',
      run: vi.fn(),
    });
  }

  win.eval(workspaceCommandsSrc);
  return { win, doc: win.document };
}

describe('workspace-commands P0-6 & P1 picker hardening', () => {
  it('never renders <kbd>undefined</kbd> for keyless plugin commands and formats Mod per platform', () => {
    const { win, doc } = bootWorkspaceCommands({ platform: 'Linux x86_64', userAgent: 'X11; Linux x86_64' });
    win.Blocks.openShortcuts();

    const modal = doc.querySelector('.shortcuts-picker');
    expect(modal).not.toBeNull();
    const kbds = [...modal.querySelectorAll('kbd')].map((el) => el.textContent);
    expect(kbds.some((t) => t.includes('undefined'))).toBe(false);
    expect(modal.textContent).not.toContain('undefined');
    // Keyless plugins are excluded from shortcut rows so no empty/undefined keycap appears
    expect(modal.textContent).not.toContain('worktrees panel');
    // Non-macOS renders Ctrl instead of hardcoded ⌘, and omits redundant Mod explanation note
    expect(kbds.some((t) => t.includes('Ctrl'))).toBe(true);
    expect(kbds.some((t) => t.includes('⌘'))).toBe(false);
    expect(modal.textContent).not.toContain('Mod 在 macOS');

    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.querySelector('.blk-picker-overlay')).toBeNull();
  });

  it('traps Tab focus inside openPicker and reverts live Theme preview on Escape', () => {
    const { win, doc } = bootWorkspaceCommands({ platform: 'MacIntel', userAgent: 'Macintosh' });
    let applied = 'tokyo-night';
    const clearPreview = vi.fn();
    const previewTheme = vi.fn();
    const apply = vi.fn((id) => { applied = id; });
    const themes = [
      { id: 'tokyo-night', name: 'Tokyo Night', colorScheme: 'dark', vars: { '--bg': '#1a1b26', '--text': '#c0caf5', '--accent': '#7aa2f7' } },
      { id: 'oyster', name: 'Oyster', colorScheme: 'light', vars: { '--bg': '#f7f7f5', '--text': '#1d1d1f', '--accent': '#2f6feb' } },
    ];
    win.Theme = {
      list: () => themes,
      getThemeList: () => themes,
      getCurrent: () => applied,
      current: () => applied,
      getMode: () => 'manual',
      getSurfaceMode: () => 'solid',
      previewTheme,
      clearPreview,
      apply,
      setMode: vi.fn(),
      setSurfaceMode: vi.fn(),
    };

    const opener = doc.getElementById('opener');
    opener.focus();
    win.Blocks.openThemePicker();

    const overlay = doc.querySelector('.blk-picker-overlay');
    expect(overlay).not.toBeNull();
    const dialog = overlay.querySelector('.blk-picker');

    // Navigate to second theme to trigger live preview
    const input = overlay.querySelector('.blk-picker-input');
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(previewTheme).toHaveBeenCalledWith('oyster');

    // Tab cycles within modal without escaping to #opener
    const focusables = [...dialog.querySelectorAll('button, input, [tabindex]')].filter((el) => !el.disabled && el.tabIndex !== -1);
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[focusables.length - 1].focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(dialog.contains(doc.activeElement)).toBe(true);
    expect(doc.activeElement).toBe(focusables[0]);

    // Shift+Tab wraps backwards inside dialog
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(doc.activeElement).toBe(focusables[focusables.length - 1]);

    // Escape closes and reverts preview without applying 'oyster'
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.querySelector('.blk-picker-overlay')).toBeNull();
    expect(clearPreview).toHaveBeenCalled();
    expect(applied).toBe('tokyo-night');
    expect(doc.activeElement).toBe(opener);
  });

  it('prevents Hosts picker from invoking add-server on Enter when filter matches 0 hosts', () => {
    const { win, doc } = bootWorkspaceCommands();
    const openAddServer = vi.fn();
    win.MsApp = { openAddServer };
    win.AppShell = {
      servers: () => [
        { id: 'local', name: '本机', kind: 'local', address: { host: '127.0.0.1' } },
        { id: 'prod', name: 'prod-box', kind: 'remote', address: { host: '10.0.0.5', port: 22 } },
      ],
      health: () => ({ state: 'online', latencyMs: 5 }),
      workspace: () => null,
      _addressOf: (s) => s.address?.host || '',
    };

    win.Blocks.openHosts();
    const input = doc.querySelector('.blk-picker-input');
    input.value = 'zzz-nonexistent-host';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));

    // 0 matching .blk-option rows -> Enter must NOT trigger add-server
    expect(doc.querySelectorAll('.blk-picker-list .blk-option')).toHaveLength(0);
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(openAddServer).not.toHaveBeenCalled();
  });
});
