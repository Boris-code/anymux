import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync('plugins/ui/client/js/mobile-ui.js', 'utf8');
let win;
afterEach(() => win?.close());
function setup({ width = 390, height = 844, landscape = false } = {}) {
  win = new JSDOM('<textarea></textarea><button>菜单</button>', { runScripts: 'outside-only', pretendToBeVisual: true }).window;
  Object.defineProperty(win, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: height, configurable: true });
  const media = { matches: landscape };
  win.matchMedia = () => media;
  const viewport = new win.EventTarget();
  viewport.height = height;
  viewport.offsetTop = 0;
  win.visualViewport = viewport;
  win.eval(source);
  return { root: win.document.documentElement, viewport, ui: win.MobileUI, media };
}

describe('mobile workspace viewport', () => {
  it.each([
    [{ width: 390 }, true],
    [{ width: 1440 }, false],
    [{ width: 844, height: 390, landscape: true }, true],
    [{ width: 844, height: 390 }, false],
  ])('keeps layout detection consistent for %j', (options, expected) => {
    const { root, ui } = setup(options);
    expect(ui.isMobile()).toBe(expected);
    expect(root.classList.contains('mobile-layout')).toBe(expected);
  });

  it('follows the visible keyboard viewport and restores navigation on blur', () => {
    const { root, viewport } = setup();
    win.document.querySelector('textarea').focus();
    viewport.height = 440;
    viewport.offsetTop = 12;
    viewport.dispatchEvent(new win.Event('resize'));
    expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('440px');
    expect(root.style.getPropertyValue('--mobile-viewport-top')).toBe('12px');
    expect(root.classList.contains('mobile-keyboard-open')).toBe(true);
    win.document.querySelector('button').focus();
    expect(root.classList.contains('mobile-keyboard-open')).toBe(false);
    viewport.height = 844;
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new win.Event('resize'));
    expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('844px');
  });

  it('detects keyboards that resize both viewports and restores navigation on dismissal', () => {
    const { root, viewport } = setup();
    win.document.querySelector('textarea').focus();
    Object.defineProperty(win, 'innerHeight', { value: 420, configurable: true });
    viewport.height = 420;
    win.dispatchEvent(new win.Event('resize'));
    expect(root.classList.contains('mobile-keyboard-open')).toBe(true);
    expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('420px');
    // Android's back button may dismiss the keyboard without blurring the editor.
    Object.defineProperty(win, 'innerHeight', { value: 844, configurable: true });
    viewport.height = 844;
    viewport.dispatchEvent(new win.Event('resize'));
    expect(win.document.activeElement.tagName).toBe('TEXTAREA');
    expect(root.classList.contains('mobile-keyboard-open')).toBe(false);
  });

  it('blurs xterm helper textarea and locks inputmode=none when soft keyboard closes', () => {
    const { root, viewport } = setup();
    const ta = win.document.querySelector('textarea');
    ta.classList.add('xterm-helper-textarea');
    ta.focus();
    Object.defineProperty(win, 'innerHeight', { value: 420, configurable: true });
    viewport.height = 420;
    win.dispatchEvent(new win.Event('resize'));
    expect(root.classList.contains('mobile-keyboard-open')).toBe(true);
    Object.defineProperty(win, 'innerHeight', { value: 844, configurable: true });
    viewport.height = 844;
    viewport.dispatchEvent(new win.Event('resize'));
    expect(root.classList.contains('mobile-keyboard-open')).toBe(false);
    expect(win.document.activeElement).not.toBe(ta);
    expect(ta.getAttribute('inputmode')).toBe('none');
  });

  it('uses a fresh height after rotation rather than the previous portrait baseline', () => {
    const { root, viewport, ui, media } = setup();
    win.document.querySelector('textarea').focus();
    Object.defineProperty(win, 'innerWidth', { value: 844, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: 390, configurable: true });
    media.matches = true;
    viewport.height = 390;
    ui.syncViewport();
    expect(root.classList.contains('mobile-keyboard-open')).toBe(false);
    Object.defineProperty(win, 'innerHeight', { value: 230, configurable: true });
    viewport.height = 230;
    ui.syncViewport();
    expect(root.classList.contains('mobile-keyboard-open')).toBe(true);
  });

  it('keeps host controls available when crossing between phone and desktop layouts', () => {
    const { ui } = setup();
    win.document.body.insertAdjacentHTML('beforeend', '<details class="mobile-server-operations"><summary>操作</summary><div><button>检测</button></div></details>');
    const operations = win.document.querySelector('details');
    Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
    ui.syncViewport();
    expect(operations.open).toBe(true);
    Object.defineProperty(win, 'innerWidth', { value: 390, configurable: true });
    ui.syncViewport();
    expect(operations.open).toBe(false);
    operations.open = true;
    ui.syncViewport();
    expect(operations.open).toBe(true);
  });

  it('does not mistake browser chrome or a desktop text field for a phone keyboard', () => {
    let ctx = setup();
    ctx.viewport.height = 500;
    ctx.viewport.dispatchEvent(new win.Event('resize'));
    expect(ctx.root.classList.contains('mobile-keyboard-open')).toBe(false);
    win.close();
    ctx = setup({ width: 1440 });
    win.document.querySelector('textarea').focus();
    ctx.viewport.height = 400;
    ctx.viewport.dispatchEvent(new win.Event('resize'));
    expect(ctx.root.classList.contains('mobile-keyboard-open')).toBe(false);
  });

  it('keeps mobile glass, narrow-phone grids, popover safe-area offset, and focus rings coherent', () => {
    const mobileCss = readFileSync('plugins/ui/client/css/mobile.css', 'utf8');
    const styleCss = readFileSync('plugins/ui/client/css/style.css', 'utf8');
    const metricsCss = readFileSync('plugins/metrics/client/css/metrics.css', 'utf8');

    expect(mobileCss).toContain('html[data-wallpaper-active] .ms-app .mobile-header');
    expect(mobileCss).toContain('html[data-wallpaper-active] .mobile-dock');
    expect(mobileCss).toMatch(/@media \(max-width:480px\)[\s\S]*\.ms-app \.ah-source-grid\s*\{\s*grid-template-columns:1fr;/);
    expect(mobileCss).toContain('.ms-mobile-workspace-filter:focus-visible');
    expect(mobileCss).toContain('@media (prefers-reduced-transparency:reduce)');
    expect(metricsCss).toContain('.pp-wt-row { grid-template-columns: minmax(0, 1fr) auto;');
    expect(styleCss).not.toContain('top: 60px !important;');
    expect(styleCss).toContain('calc(env(safe-area-inset-top, 0px) + var(--native-titlebar-h, 0px) + var(--mobile-header-height, 48px) + 8px)');
  });
});
