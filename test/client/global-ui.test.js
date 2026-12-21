import { indexSource as composedIndex, pageStyles } from '../helpers/pages.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const styles = pageStyles();
const appSource = readFileSync('plugins/ui/client/js/app.js', 'utf8');
const indexSource = composedIndex();

describe('global UI system', () => {
  it('defines theme-derived surface, radius, control and focus tokens', () => {
    ['--ui-radius-sm', '--ui-radius-md', '--ui-control-sm', '--ui-surface',
      '--ui-border-soft', '--ui-shadow-md'].forEach((token) => {
      expect(styles).toContain(token);
    });
    expect(styles).toContain('button:focus-visible');
    expect(styles).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('keeps desktop and mobile navigation layouts explicitly covered', () => {
    expect(styles).toContain('@media (max-width: 767px)');
    expect(indexSource).toContain('class="mobile-dock"');
    expect(indexSource).toMatch(/href="\/css\/style\.css(\?v=\d+)?"/);
    expect(indexSource).toMatch(/src="\/js\/app\.js(\?v=\d+)?"/);
  });

  it('keeps the mobile terminal header compact while exposing a workspace sheet', () => {
    expect(indexSource).toContain('class="mobile-workspace-trigger"');
    expect(indexSource).toContain('data-action="mobile-workspace"');
    expect(styles).toContain('.ms-mobile-workspace-sheet');
    expect(styles).toContain('.ms-mobile-workspace-tools');
    expect(styles).toMatch(/\.mobile-header\s*\{[\s\S]*?height:\s*48px;[\s\S]*?min-height:\s*48px;/);
    expect(styles).toMatch(/\.ms-topbar,\s*\.ms-topbar\.terminal-layout\s*\{\s*display:\s*none/);
    expect(styles).not.toContain('.mobile-header {\n  flex-wrap: wrap;');
  });

  it('lets long status pages scroll without unlocking the terminal viewport', () => {
    expect(styles).toMatch(/\.ms-app\.mode-status \.ms-main,[\s\S]*?\.ms-app\.mode-settings \.ms-main\s*\{[\s\S]*?height:\s*100vh;[\s\S]*?overflow-y:\s*auto/);
    expect(styles).toMatch(/@media \(max-width:\s*767px\)[\s\S]*?\.ms-app\.mode-status \.ms-main,[\s\S]*?height:\s*calc\(100dvh - env\(safe-area-inset-bottom, 0px\)\);[\s\S]*?overflow-y:\s*auto/);
    expect(styles).toMatch(/@media \(max-width:\s*767px\)[\s\S]*?\.ms-app\.mode-terminal \.ms-main\s*\{[\s\S]*?height:\s*calc\(100dvh - env\(safe-area-inset-bottom, 0px\)\);[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;[\s\S]*?overflow:\s*hidden/);
    expect(styles).toMatch(/\.ms-content\.terminal-mode\s*\{[\s\S]*?width:\s*100%;[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;[\s\S]*?flex:\s*1 1 auto/);
    // The shell sizes the stage and view, the terminal plugin its container.
    expect(styles).toMatch(/\.ms-content\.terminal-mode \.terminal-stage,\s*\.ms-content\.terminal-mode \.terminal-view\s*\{[\s\S]*?width:\s*100%;[\s\S]*?min-width:\s*0;/);
    expect(styles).toMatch(/\.ms-content\.terminal-mode \.terminal-container\s*\{\s*width:\s*100%;[\s\S]*?min-width:\s*0;/);
  });

  it('keeps the new-shell terminal inside the exact remaining content height', () => {
    expect(styles).toMatch(/\.ms-content\.terminal-mode \.terminal-view\s*\{[\s\S]*?height:\s*100%;[\s\S]*?max-height:\s*100%/);
    expect(styles).toMatch(/\.ms-app\.mode-terminal \.ms-main\s*\{[\s\S]*?display:\s*grid;[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\) auto/);
    expect(styles).toMatch(/\.ms-app\.mode-terminal \.ms-content\.terminal-mode\s*\{[\s\S]*?grid-column:\s*1;[\s\S]*?grid-row:\s*2;[\s\S]*?height:\s*auto/);
  });

  it('colors the fractional terminal row remainder with the active theme', () => {
    expect(styles).toMatch(/\.terminal-container \.xterm-viewport\s*\{\s*background-color:\s*var\(--bg-primary\)/);
  });

  it('defines canonical design tokens, z-index ladder, dialog primitives, and light/dark scheme contracts', () => {
    [
      '--font-ui', '--font-mono', '--ui-radius-xs', '--radius-float',
      '--dur-fast', '--dur-base', '--ease-out', '--workspace-chrome-height',
      '--mobile-header-height', '--z-dock', '--z-popover', '--z-menu',
      '--z-sheet', '--z-fp-popover', '--z-fp-lightbox', '--z-modal',
      '--z-block-menu', '--z-palette', '--z-context-menu', '--z-toast',
      '--ui-backdrop-scrim',
    ].forEach((token) => {
      expect(styles).toContain(token);
    });
    expect(styles).toMatch(/html\[data-color-scheme="dark"\]\s*\{[^}]*color-scheme:\s*dark/);
    expect(styles).toMatch(/html\[data-color-scheme="light"\]\s*\{[^}]*color-scheme:\s*light/);
    expect(styles).toContain('.ms-btn.danger');
    ['.ms-dialog-head', '.ms-dialog-body', '.ms-dialog-form', '.ms-dialog-input',
      '.ms-dialog-list', '.ms-dialog-card', '.ms-dialog-row', '.ms-dialog-actions'].forEach((cls) => {
      expect(styles).toContain(cls);
    });
    expect(styles).not.toMatch(/--glass-chrome-blur:\s*max\(/);
    expect(styles).not.toMatch(/--glass-float-blur:\s*max\(/);
    expect(styles).not.toMatch(/html\[data-backdrop-active\] :is\(\.appearance-section-card[^}]*overflow:\s*hidden/);
    expect(styles.match(/\.ms-app \.ms-card:not\(\.kpi\):not\(\.server-hero\)/g)).toHaveLength(3);
    expect(styles).not.toContain('.ms-app .ms-card:not(.kpi),');
  });

  it('keeps shell markup, topbar/sidebar cohesion, and mobile/macOS safe areas intact', () => {
    expect(indexSource).not.toContain('<header class="ms-topbar"');
    expect(indexSource).toContain('<div class="ms-topbar" id="ms-topbar">');
    expect(indexSource).toMatch(/class="icon-btn workspace-notification"[\s\S]*?class="notification-bell-count"/);
    expect(indexSource).not.toContain('brand-meta');
    expect(indexSource).not.toContain('brand-short');
    expect(styles).toContain('.tree-view-toggle');
    expect(styles).not.toContain('.ms-app.mode-terminal.sidebar-collapsed .sidebar-footer .nav-item:last-child::after');
    expect(styles).toContain('.ms-app.mode-terminal.sidebar-collapsed .workspace-chrome .workspace-jump { display:none; }');
    expect(styles).not.toMatch(/@media \(min-width:768px\) and \(max-width:950px\)\s*\{\s*\.workspace-chrome \.ms-topbar \.crumb \{ display:none; \}/);
    expect(styles).toContain('html.tmux-native-titlebar:not(.tmux-native-fullscreen) .ms-app .mobile-header');
    expect(styles).toMatch(/\.mobile-keyboard-open \.ms-app \.mobile-header\s*\{[^}]*padding-top:\s*env\(safe-area-inset-top,\s*0px\)/);
    expect(styles).toContain('.ms-app:not(.mode-terminal) .mobile-header { padding-right:240px; }');
  });

  it('escapes HTML via pure strings without DOM allocation and skips FabScene matching on desktop status ticks while pruning stale panes', () => {
    const escStart = appSource.indexOf('var _ESCAPE_HTML_MAP');
    const escEnd = appSource.indexOf('// === Status WebSocket ===');
    const escFn = new Function(appSource.slice(escStart, escEnd) + '; return escapeHtml;')();
    expect(escFn(`<a href="x" data-k='y'>a & b</a>`)).toBe('&lt;a href=&quot;x&quot; data-k=&#39;y&#39;&gt;a &amp; b&lt;/a&gt;');
    expect(escFn(null)).toBe('');
    expect(appSource.slice(escStart, escEnd)).not.toContain('createElement');

    const statusStart = appSource.indexOf('class StatusSocket {');
    const statusEnd = appSource.indexOf('// === Init ===');
    const loadScenes = () => { throw new Error('should not call loadScenes on desktop'); };
    const matchScene = () => { throw new Error('should not call matchScene on desktop'); };
    const win = { _paneSceneMap: { '%1': 'claude', '%stale': 'vim' } };
    const doc = { querySelector: () => null };
    const StatusSocket = new Function(
      'window', 'document', 'FabScene', 'MobileUI', 'Api',
      appSource.slice(statusStart, statusEnd) + '; return StatusSocket;',
    )(win, doc, { loadScenes, matchScene }, { isMobile: () => false }, { activeServerId: () => 'local' });

    const sock = new StatusSocket();
    sock._handleStatusUpdate({
      sessions: [{ id: '$1', windowDetails: [{ id: '@1', panes: [{ id: '%1', command: 'claude' }] }] }],
    }, 'local');
    expect(win._paneSceneMap).toEqual({ '%1': 'claude' });
  });
});
