import { indexSource as composedIndex } from '../helpers/pages.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const themeSource = readFileSync('plugins/ui/client/js/theme.js', 'utf8');
const terminalSource = readFileSync('plugins/terminal/client/js/terminal.js', 'utf8');
const serversSource = readFileSync('plugins/ui/client/js/servers.js', 'utf8');
const appShellSource = readFileSync('plugins/ui/client/js/app-shell.js', 'utf8');
const msAppSource = readFileSync('plugins/ui/client/js/ms-app.js', 'utf8');
const indexSource = composedIndex();

let dom;

function loadTheme(themeId, { native = false, transparency, legacyNative = false, glass, appearance = false, engine, liquid = false, mobile = false } = {}) {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    url: 'https://anymux.test/',
  });
  if (themeId) dom.window.localStorage.setItem('tmux_theme', themeId);
  if (transparency !== undefined) dom.window.localStorage.setItem('tmux_native_transparency', transparency);
  if (glass !== undefined) dom.window.localStorage.setItem('tmux_native_glass_intensity', glass);
  if (appearance) dom.window.webkit = {
    messageHandlers: { anymuxAppearance: { postMessage: vi.fn() } },
  };
  if (native) dom.window.__anymuxTransparency = true;
  if (engine) dom.window.__anymuxGlassEngine = engine;
  if (liquid) dom.window.__anymuxLiquidGlass = true;
  if (mobile) dom.window.MobileUI = { isMobile: () => true };
  if (legacyNative) dom.window.document.documentElement.classList.add('tmux-native-shell');
  dom.window.eval(themeSource);
  return dom.window.Theme;
}

function renderSettings() {
  dom.window.Store = { getState: () => ({ ui: { showPerformance: true } }) };
  loadSlots(dom.window);
  dom.window.eval(appShellSource);
  dom.window.AppShell.setHeader = vi.fn();
  dom.window.eval(serversSource);
  dom.window.document.body.innerHTML = dom.window.ServersPage.renderSettings();
}

function storageChange(key, value) {
  if (key === null) dom.window.localStorage.clear();
  else if (value === null) dom.window.localStorage.removeItem(key);
  else dom.window.localStorage.setItem(key, value);
  dom.window.dispatchEvent(new dom.window.StorageEvent('storage', {
    key,
    newValue: value,
    storageArea: dom.window.localStorage,
  }));
}

afterEach(() => {
  if (dom) dom.window.close();
  dom = null;
});

describe('extended terminal themes', () => {
  it('registers all 12 curated photography palettes and their preview metadata', () => {
    const Theme = loadTheme();
    const lightIds = ['misty-ink', 'pastel-pine', 'frost-peak'];
    for (const id of [
      'aurora-starlight', 'geminid-pier', 'fuji-startrails', 'starry-pine',
      'alpine-night', 'amber-pine', 'miura-dusk', 'fuji-clouds',
      'matterhorn-night', 'misty-ink', 'pastel-pine', 'frost-peak',
    ]) {
      const theme = Theme.getThemeList().find((entry) => entry.id === id);
      expect(theme, id).toBeTruthy();
      expect(theme.description).toBeTruthy();
      expect(theme.defaultSurface).toBeTruthy();
      expect(theme.terminal.background).toBe(theme.colors['--workspace-bg']);
      expect(theme.colorScheme).toBe(lightIds.includes(id) ? 'light' : 'dark');
    }
  });

  it('applies a curated palette to both UI and terminal', () => {
    const Theme = loadTheme('matterhorn-night');
    expect(Theme.getCurrent()).toBe('matterhorn-night');
    expect(Theme.getTerminalTheme().background).toBe('#0c141d');
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('matterhorn-night');
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-primary')).toBe('#0c141d');
  });

  it.each([
    ['deep-current', 'aurora-starlight'], ['solarized-dark', 'aurora-starlight'],
    ['forest-ink', 'geminid-pier'], ['tokyo-night', 'starry-pine'],
    ['tokyo-night-storm', 'starry-pine'], ['nord', 'alpine-night'],
    ['gruvbox-dark', 'amber-pine'], ['rose-pine-moon', 'amber-pine'],
    ['one-dark', 'miura-dusk'], ['graphite', 'fuji-clouds'],
    ['prism', 'matterhorn-night'], ['catppuccin-mocha', 'matterhorn-night'],
    ['catppuccin-mocha-pastel', 'matterhorn-night'], ['dracula', 'matterhorn-night'],
    ['oyster', 'misty-ink'], ['solarized-light', 'pastel-pine'],
    ['github-light', 'frost-peak'],
  ])('migrates retired %s to %s one-way without legacy key back-overwrite', (oldId, newId) => {
    const Theme = loadTheme(oldId, { native: true, transparency: '25', glass: '65', appearance: true });
    expect(Theme.getCurrent()).toBe(newId);
    expect(Theme.getThemeList().some((theme) => theme.id === oldId)).toBe(false);
    expect(Theme.getTerminalTheme(oldId)).toEqual(Theme.getTerminalTheme(newId));
    expect(Theme.getName(oldId)).toBe(Theme.getName(newId));
    expect([Theme.getTransparency(), Theme.getGlassIntensity()]).toEqual([25, 65]);

    // Applying a new theme writes ONLY anymux_appearance_v4; legacy keys must not overwrite v4.
    Theme.apply('frost-peak');
    expect(dom.window.localStorage.getItem('anymux_appearance_v4')).toContain('frost-peak');
    storageChange('tmux_theme', oldId);
    storageChange('tmux_native_transparency', '10');
    storageChange('anymux_appearance_v3', JSON.stringify({ version: 3, themeUpdatedAt: Date.now() + 5000, theme: { themeId: 'misty-ink' } }));
    expect(Theme.getCurrent()).toBe('frost-peak');
    expect(Theme.getTransparency()).toBe(25);
  });

  it.each(['unknown-theme', '__proto__', 'toString'])('safely falls back for invalid saved theme %s', (id) => {
    const Theme = loadTheme(id);
    expect(Theme.getCurrent()).toBe('aurora-starlight');
    Theme.apply(id);
    expect(Theme.getCurrent()).toBe('aurora-starlight');
    expect(Theme.getTerminalTheme(id)).toEqual(Theme.getTerminalTheme('aurora-starlight'));
  });

  it('announces theme changes so rendered previews can rebuild embedded colors', () => {
    const Theme = loadTheme();
    const listener = vi.fn();
    dom.window.document.addEventListener('tmux-theme-change', listener);

    Theme.apply('frost-peak');

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0].detail.themeId).toBe('frost-peak');
  });

  it('loads the theme before its terminal and preview consumers', () => {
    const page = new JSDOM(indexSource, { url: 'https://anymux.test/' });
    try {
      // Content-hash caching is verified by weak-network.test.js; asset presence
      // and load order must not depend on a historical manual ?v= counter.
      const scripts = [...page.window.document.querySelectorAll('script[src]')].map((script) => new URL(script.src).pathname);
      const styles = [...page.window.document.querySelectorAll('link[rel="stylesheet"]')].map((link) => new URL(link.href).pathname);
      expect(scripts).toEqual(expect.arrayContaining(['/js/theme.js', '/js/terminal.js', '/js/file-preview.js']));
      expect(styles).toContain('/css/style.css');
      for (const consumer of ['/js/terminal.js', '/js/file-preview.js']) {
        expect(scripts.indexOf('/js/theme.js')).toBeLessThan(scripts.indexOf(consumer));
      }
    } finally { page.window.close(); }
  });
});

// Independent WCAG calculation for opaque colors and an 8% backdrop stress case.
// This does not guarantee contrast at arbitrary user-selected window transparency.
function contrastRatio(foreground, background) {
  const linear = (value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (color) => color.reduce((sum, value, index) =>
    sum + linear(value) * [0.2126, 0.7152, 0.0722][index], 0);
  const [a, b] = [luminance(foreground), luminance(background)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const channels = (color) => [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16));

describe('workbench semantic palettes', () => {
  it('curates twelve photography themes with aurora-starlight as the default', () => {
    const Theme = loadTheme();
    expect(Theme.getCurrent()).toBe('aurora-starlight');
    expect(Theme.getThemeList().map(({ id }) => id)).toEqual([
      'aurora-starlight', 'geminid-pier', 'fuji-startrails', 'starry-pine',
      'alpine-night', 'amber-pine', 'miura-dusk', 'fuji-clouds',
      'matterhorn-night', 'misty-ink', 'pastel-pine', 'frost-peak',
    ]);
  });

  it('provides readable text and accent across opaque surfaces and lightly tinted backdrops', () => {
    const Theme = loadTheme();
    for (const { id, colors } of Theme.getThemeList()) {
      Theme.apply(id);
      const root = dom.window.document.documentElement;
      const alpha = 0.92;
      const scheme = ['misty-ink', 'pastel-pine', 'frost-peak'].includes(id) ? 'light' : 'dark';
      expect(root.style.colorScheme, id).toBe(scheme);
      for (const surface of ['bg', 'sidebar', 'panel', 'hover']) {
        const hex = colors['--workspace-' + surface];
        expect(hex, id + ': ' + surface).toMatch(/^#[0-9a-f]{6}$/i);
        expect(root.style.getPropertyValue('--workspace-' + surface)).toBe(hex);
        const opaque = channels(hex);
        // Stress the surface with 8% black/white, independently of native sliders.
        const backdrops = [opaque, ...[0, 255].map((value) =>
          opaque.map((channel) => channel * alpha + value * (1 - alpha)))];
        for (const background of backdrops) {
          for (const name of ['text', 'muted', 'accent']) {
            const contrast = contrastRatio(channels(colors['--workspace-' + name]), background);
            expect(contrast, id + '/' + surface + '/' + name).toBeGreaterThanOrEqual(4.5);
          }
          expect(contrastRatio(channels(colors['--workspace-line-strong']), background),
            id + '/' + surface + '/control boundary').toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it('returns immutable terminal palette copies and preserves authored ANSI slots', () => {
    const Theme = loadTheme();
    for (const [id, unchanged] of [
      ['aurora-starlight', { foreground: '#e4f4f1', blue: '#6ec2e8', green: '#5ce0b2' }],
      ['starry-pine', { foreground: '#e6edf7', blue: '#8fb8ea', red: '#ed94a2' }],
      ['misty-ink', { foreground: '#1f252d', blue: '#31587d', red: '#9e353d' }],
      ['amber-pine', { foreground: '#f2e9e4', yellow: '#ecc88a' }],
    ]) {
      expect(Theme.getTerminalTheme(id), id).toMatchObject(unchanged);
    }
    const palette = Theme.getTerminalTheme('aurora-starlight');
    expect(palette.cursor).toBe('#5ce0b2');
    palette.blue = '#000000';
    expect(Theme.getTerminalTheme('aurora-starlight').blue).toBe('#6ec2e8');
  });

  it('keeps default text, selection, and all 15 ANSI foreground slots readable in every palette', () => {
    const Theme = loadTheme();
    const ansi = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
    for (const { id } of Theme.getThemeList()) {
      const palette = Theme.getTerminalTheme(id);
      for (const key of ['foreground', 'cursor', ...ansi]) {
        expect(palette[key], id + '/' + key).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrastRatio(channels(palette[key]), channels(palette.background)), id + '/' + key)
          .toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(channels(palette.selectionForeground), channels(palette.selectionBackground)), id + '/selection')
        .toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps semantic action text readable in all palettes', () => {
    const Theme = loadTheme();
    for (const { id, colors } of Theme.getThemeList()) {
      for (const color of ['--accent-blue', '--accent-green', '--accent-red', '--accent-yellow', '--accent-purple', '--accent-orange', '--accent-cyan']) {
        expect(colors[color], id + '/' + color).toMatch(/^#[0-9a-f]{6}$/i);
        for (const surface of ['--bg-primary', '--bg-card', '--bg-deep']) {
          expect(contrastRatio(channels(colors[color]), channels(colors[surface])), id + '/' + color + ' on ' + surface)
            .toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('maintains distinct 3-tier text hierarchy, visible subtle borders, on-accent ink, and faithful accents', () => {
    const Theme = loadTheme();
    for (const { id, colors } of Theme.getThemeList()) {
      const pri = colors['--text-primary'];
      const sec = colors['--text-secondary'];
      const mut = colors['--text-muted'];
      expect(pri, id).not.toBe(sec);
      expect(sec, id).not.toBe(mut);
      expect(contrastRatio(channels(pri), channels(colors['--bg-primary'])), id + '/pri>sec')
        .toBeGreaterThan(contrastRatio(channels(sec), channels(colors['--bg-primary'])));
      expect(contrastRatio(channels(sec), channels(colors['--bg-primary'])), id + '/sec>mut')
        .toBeGreaterThan(contrastRatio(channels(mut), channels(colors['--bg-primary'])));
      for (const surface of ['--bg-primary', '--bg-card', '--bg-deep']) {
        const bg = channels(colors[surface]);
        expect(contrastRatio(channels(pri), bg), id + '/pri/' + surface).toBeGreaterThanOrEqual(7.0);
        expect(contrastRatio(channels(sec), bg), id + '/sec/' + surface).toBeGreaterThanOrEqual(5.5);
        expect(contrastRatio(channels(mut), bg), id + '/mut/' + surface).toBeGreaterThanOrEqual(4.6);
      }

      // Subtle borders must never vanish (1.00:1) against card or sidebar surfaces.
      expect(contrastRatio(channels(colors['--border-subtle']), channels(colors['--bg-card'])), id + '/border-card')
        .toBeGreaterThan(1.15);
      expect(contrastRatio(channels(colors['--border-subtle']), channels(colors['--bg-deep'])), id + '/border-deep')
        .toBeGreaterThan(1.15);

      // On-accent inks must meet WCAG AA (>= 4.6) against both workspace accent and accent-blue.
      expect(colors['--workspace-on-accent'], id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(colors['--ui-on-accent'], id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrastRatio(channels(colors['--workspace-on-accent']), channels(colors['--workspace-accent'])), id + '/ws-on-accent')
        .toBeGreaterThanOrEqual(4.6);
      expect(contrastRatio(channels(colors['--ui-on-accent']), channels(colors['--workspace-accent'])), id + '/ui-on-ws-accent')
        .toBeGreaterThanOrEqual(4.6);
      expect(contrastRatio(channels(colors['--ui-on-accent']), channels(colors['--accent-blue'])), id + '/ui-on-blue')
        .toBeGreaterThanOrEqual(4.6);
      expect(colors['--ui-on-yellow'], id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(colors['--ui-on-red'], id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrastRatio(channels(colors['--ui-on-yellow']), channels(colors['--accent-yellow'])), id + '/ui-on-yellow')
        .toBeGreaterThanOrEqual(4.6);
      expect(contrastRatio(channels(colors['--ui-on-red']), channels(colors['--accent-red'])), id + '/ui-on-red')
        .toBeGreaterThanOrEqual(4.6);
    }

    const byId = Object.fromEntries(Theme.getThemeList().map((entry) => [entry.id, entry]));
    expect(byId['aurora-starlight'].colors['--accent-green']).toBe('#5ce0b2');
    expect(byId['misty-ink'].colors['--bg-card']).toBe('#f8f9fb');
    expect(byId['frost-peak'].colors['--bg-primary']).toBe('#f2f5fa');
  });

  it('pairs each built-in theme with a readable brightBlack foreground slot', () => {
    const Theme = loadTheme();
    for (const { id } of Theme.getThemeList()) {
      const palette = Theme.getTerminalTheme(id);
      expect(contrastRatio(channels(palette.brightBlack), channels(palette.background)), id + '/brightBlack')
        .toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each([false, true])('enables per-cell contrast in terminal mode nozoom=%s', (nozoom) => {
    loadTheme();
    dom.window.state = { currentPane: '%test', currentServer: 'local' };
    dom.window.eval(terminalSource);
    dom.window.Terminal = function (options) { this.options = options; };
    const term = dom.window.createTerminalInstance(120, 40, nozoom);
    expect(term.options.minimumContrastRatio).toBe(4.5);
    expect(term.options.theme.brightBlack).toMatch(/^#[0-9a-f]{6}$/i);
    expect(term.options.macOptionClickForcesSelection).toBe(!nozoom);
  });

  it('keeps picker previews opaque and isolated from native transparency and caller mutations', () => {
    const Theme = loadTheme('matterhorn-night', { native: true, transparency: '40' });
    const preview = Theme.getThemeList().find(({ id }) => id === 'matterhorn-night');
    expect(Theme.getTerminalTheme().background).toBe('rgba(0, 0, 0, 0)');
    expect(preview.terminal.background).toBe('#0c141d');
    preview.terminal.blue = '#000000';
    expect(Theme.getTerminalTheme().blue).toBe('#74b6de');
    renderSettings();
    const card = dom.window.document.querySelector('.theme-card[data-theme="matterhorn-night"]');
    expect(card.querySelector('.theme-card-description').textContent).toContain('午夜钴青');
    expect(card.querySelectorAll('.theme-card-swatches i')).toHaveLength(6);
    expect(card.querySelectorAll('.theme-card-swatches i')[3].style.background).toBe('rgb(116, 182, 222)');
  });
});

describe('native glass & surface transparency', () => {
  it('only exposes the system glass intensity control on legacy system engine in desktop mode', () => {
    const Theme = loadTheme(null, { native: true, glass: '35' });
    renderSettings();
    Theme.setGlassIntensity(0);
    expect(Theme.supportsGlassIntensity()).toBe(false);
    expect(dom.window.document.getElementById('native-glass-intensity')).toBeNull();
    expect(dom.window.document.getElementById('surface-glassIntensity')).toBeNull();
  });

  it('bounds native glass intensity values before sending them to native', () => {
    const Theme = loadTheme(null, { native: true, appearance: true });
    const send = dom.window.webkit.messageHandlers.anymuxAppearance.postMessage;
    expect(Theme.getGlassIntensity()).toBe(100);
    expect(send).toHaveBeenLastCalledWith({ glassIntensity: 100 });
    for (const [value, expected] of [[0, 0], [34.7, 35], [150, 100], [-10, 0], ['bad', 100]]) {
      Theme.setGlassIntensity(value);
      expect(Theme.getGlassIntensity()).toBe(expected);
      expect(send).toHaveBeenLastCalledWith({ glassIntensity: expected });
    }
  });

  it('renders unified system-engine controls in desktop mode without duplicate legacy blocks', () => {
    const Theme = loadTheme(null, { native: true, appearance: true, glass: '65', transparency: '40' });
    Theme.setSurface({ mode: 'desktop', nativeEngine: 'system', transparency: 40, glassIntensity: 65 });
    renderSettings();
    dom.window.eval(msAppSource);
    dom.window.MsApp._bindEvents();
    expect(dom.window.document.getElementById('native-transparency')).toBeNull();
    expect(dom.window.document.getElementById('native-glass-intensity')).toBeNull();

    const transSlider = dom.window.document.getElementById('surface-transparency');
    const glassSlider = dom.window.document.getElementById('surface-glassIntensity');
    const glassOutput = dom.window.document.getElementById('surface-glassIntensity-value');
    const send = dom.window.webkit.messageHandlers.anymuxAppearance.postMessage;

    expect([transSlider.min, transSlider.max, transSlider.value]).toEqual(['0', '50', '40']);
    expect([glassSlider.min, glassSlider.max, glassSlider.value]).toEqual(['0', '100', '65']);

    glassSlider.value = '25';
    glassSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(glassOutput.textContent).toBe('25%');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ glassIntensity: 25, mode: 'desktop', engine: 'system' }));
    expect(Theme.getTransparency()).toBe(40);
  });
});

describe('native window transparency', () => {
  it.each([false, true])('keeps unsupported clients opaque with saved preferences (legacy native: %s)', (legacyNative) => {
    const Theme = loadTheme('prism', { transparency: '35', legacyNative });
    const root = dom.window.document.documentElement;
    renderSettings();

    Theme.setTransparency(50);
    expect(Theme.supportsTransparency()).toBe(false);
    expect(Theme.getTransparency()).toBe(0);
    expect(Theme.getTerminalTheme().background).toBe('#0c141d');
    expect(root.hasAttribute('data-native-transparency')).toBe(false);
    expect(dom.window.document.getElementById('surface-transparency')).toBeNull();
    expect(dom.window.document.querySelector('[data-action="set-surface-mode"][data-mode="desktop"]')).toBeNull();
  });

  it('defaults to opaque and persists only a bounded integer percentage in anymux_appearance_v4', () => {
    const Theme = loadTheme(null, { native: true });
    const changed = vi.fn();
    dom.window.document.addEventListener('tmux-transparency-change', changed);

    expect(Theme.supportsTransparency()).toBe(true);
    expect(Theme.getTransparency()).toBe(0);
    for (const [input, expected] of [[27.6, 28], [90, 50], [-10, 0], ['invalid', 0]]) {
      Theme.setTransparency(input);
      expect(Theme.getTransparency()).toBe(expected);
      expect(JSON.parse(dom.window.localStorage.getItem('anymux_appearance_v4')).surfaces.native.transparency).toBe(expected);
      expect(dom.window.document.documentElement.hasAttribute('data-native-transparency')).toBe(expected > 0);
    }
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('restores transparency and keeps palette colors intact across theme changes', () => {
    const Theme = loadTheme('matterhorn-night', { native: true, transparency: '25' });
    const root = dom.window.document.documentElement;

    expect(Theme.getTransparency()).toBe(25);
    expect(root.style.getPropertyValue('--native-window-background')).toBe('rgba(12, 20, 29, 0.75)');
    expect(Theme.getTerminalTheme().background).toBe('rgba(0, 0, 0, 0)');

    Theme.apply('frost-peak');
    const transparentPalette = Theme.getTerminalTheme();
    expect(Theme.getTransparency()).toBe(25);
    expect(root.style.getPropertyValue('--native-window-background')).toBe('rgba(242, 245, 250, 0.75)');
    expect(root.style.getPropertyValue('--bg-primary')).toBe('#f2f5fa');

    Theme.setTransparency(0);
    expect(Theme.getTerminalTheme()).toEqual({ ...transparentPalette, background: '#f2f5fa' });
    expect(root.hasAttribute('data-native-transparency')).toBe(false);
  });

  it('updates mounted terminals when preferences change locally or via cross-tab v3 storage', () => {
    const Theme = loadTheme(null, { native: true });
    dom.window.eval(terminalSource);
    const term = { options: { theme: Theme.getTerminalTheme() } };
    dom.window.terminalState.term = term;

    Theme.setTransparency(30);
    expect(term.options.theme.background).toBe('rgba(0, 0, 0, 0)');

    const snap = Theme.getSnapshot();
    snap.themes.native.themeId = 'matterhorn-night';
    snap.surfaces.native.transparency = 15;
    storageChange('anymux_appearance_v4', JSON.stringify(snap));
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('matterhorn-night');
    expect(term.options.theme.foreground).toBe('#e5eef6');
    expect(Theme.getTransparency()).toBe(15);
    expect(dom.window.document.documentElement.style.getPropertyValue('--native-window-background'))
      .toBe('rgba(12, 20, 29, 0.85)');

    storageChange(null, null);
    expect(Theme.getTransparency()).toBe(0);
    expect(term.options.theme.background).toBe('#07191d');
  });

  it('renders an accessible native transparency slider under desktop mode and applies input immediately', () => {
    const Theme = loadTheme(null, { native: true, transparency: '20', engine: 'material', appearance: true });
    renderSettings();
    dom.window.eval(msAppSource);
    dom.window.MsApp._bindEvents();
    const slider = dom.window.document.getElementById('surface-transparency');
    const output = dom.window.document.getElementById('surface-transparency-value');

    expect(slider.type).toBe('range');
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['0', '50', '1', '20']);
    expect(slider.labels[0].textContent).toBe('窗口透明度');
    expect(output.textContent).toBe('20%');

    slider.value = '35';
    slider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    expect(Theme.getTransparency()).toBe(35);
    expect(output.textContent).toBe('35%');
    expect(dom.window.document.documentElement.hasAttribute('data-native-transparency')).toBe(true);
  });

  it('keeps left and right sidebars transparent under native transparency', () => {
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');
    const previewWorkspaceCss = readFileSync('plugins/files/client/css/file-preview-workspace.css', 'utf8');

    expect(workspaceCss).toContain('html[data-native-transparency] .workspace-chrome .brand { background:transparent; }');
    expect(workspaceCss).toContain(
      'html[data-native-transparency] .ms-app .ms-sidebar .sidebar-footer,html[data-native-transparency] .ms-app.sidebar-collapsed .ms-sidebar .sidebar-footer { background:transparent; }',
    );
    expect(previewWorkspaceCss).toMatch(/html\[data-native-transparency\] \.fp-overlay\.fp-side:not\(\.fp-side-maximized\)/);
    expect(previewWorkspaceCss).toMatch(/html\[data-native-transparency\] \.fp-dock \.fp-dock-tab-item\.active/);
    expect(previewWorkspaceCss).toMatch(/html\[data-native-transparency\] \.fp-dock \.fp-embedded/);

    loadTheme('tokyo-night', { native: true, transparency: '25' });
    const doc = dom.window.document;
    const style = doc.createElement('style');
    const concreteCss = (workspaceCss + '\n' + previewWorkspaceCss)
      .replace(/color-mix\((?:[^()]|\([^()]*\))*\)/g, '#16161e')
      .replace(/var\(--fp-bg(?:,[^)]+)?\)/g, '#1a1b26')
      .replace(/var\(--fp-panel(?:,[^)]+)?\)/g, '#24283b')
      .replace(/var\(--workspace-bg(?:,[^)]+)?\)/g, '#1a1b26')
      .replace(/var\(--workspace-sidebar(?:,[^)]+)?\)/g, '#16161e')
      .replace(/var\(--workspace-panel(?:,[^)]+)?\)/g, '#24283b')
      .replace(/var\(--workspace-[a-z-]+(?:,[^)]+)?\)/g, '#2f3450')
      .replace(/var\(--fp-[a-z-]+(?:,[^)]+)?\)/g, '#2f3450');
    style.textContent = concreteCss;
    doc.head.appendChild(style);

    doc.body.innerHTML = `
      <div class="ms-app sidebar-collapsed mode-terminal">
        <header class="workspace-chrome"><div class="brand"></div></header>
        <aside class="ms-sidebar"><div class="sidebar-footer"></div></aside>
        <main class="ms-main">
          <div class="fp-overlay fp-side fp-dock">
            <div class="fp-modal">
              <div class="fp-dock-tabs">
                <div class="fp-dock-tab-item active"></div>
              </div>
              <div class="fp-embedded"></div>
            </div>
          </div>
        </main>
      </div>
    `;

    const targets = [
      doc.querySelector('.workspace-chrome .brand'),
      doc.querySelector('.ms-sidebar .sidebar-footer'),
      doc.querySelector('.fp-overlay.fp-side.fp-dock'),
      doc.querySelector('.fp-dock .fp-modal'),
      doc.querySelector('.fp-dock .fp-dock-tab-item.active'),
      doc.querySelector('.fp-dock .fp-embedded'),
    ];
    for (const el of targets) {
      expect(dom.window.getComputedStyle(el).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    }

    doc.documentElement.removeAttribute('data-native-transparency');
    expect(dom.window.getComputedStyle(doc.querySelector('.fp-overlay.fp-side.fp-dock')).backgroundColor).toBe('rgb(26, 27, 38)');
    expect(dom.window.getComputedStyle(doc.querySelector('.ms-sidebar .sidebar-footer')).backgroundColor).toBe('rgb(22, 22, 30)');
    expect(dom.window.getComputedStyle(doc.querySelector('.workspace-chrome .brand')).backgroundColor).toBe('rgb(22, 22, 30)');
  });

  it('preserves Liquid Glass and wallpaper transparency for expanded sidebar footer, Stage View, and LayoutPicker', () => {
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const layoutPickerJs = readFileSync('plugins/layouts/client/js/layout-picker.js', 'utf8');

    expect(workbenchCss).toContain('.seam-wing-card, .seam-deck-back, .seam-wp-sheet');
    expect(workbenchCss).toContain('.seam-edge-drawer, .seam-ribbon-minimap, .seam-wp-zoom-controls, .seam-ratio-bubble');
    expect(layoutPickerJs).toContain('html[data-backdrop-active] .lp-view-popover');

    const Theme = loadTheme('tokyo-night', { native: true, transparency: '25' });
    Theme.setSurface({ mode: 'desktop', nativeEngine: 'liquid-regular', transparency: 30 });
    const doc = dom.window.document;
    const style = doc.createElement('style');
    const sanitizedCss = (workspaceCss + '\n' + workbenchCss)
      .replace(/@supports[^{]*\{([\s\S]*?\})\s*\}/g, '$1')
      .replace(/var\(--workspace-bg(?:,\s*var\([^)]+\)|,[^)]+)?\)/g, '#1a1b26')
      .replace(/var\(--workspace-sidebar(?:,\s*var\([^)]+\)|,[^)]+)?\)/g, '#16161e')
      .replace(/var\(--workspace-panel(?:,\s*var\([^)]+\)|,[^)]+)?\)/g, '#24283b')
      .replace(/var\(--[a-z-]+(?:,\s*var\([^)]+\)|,[^)]+)?\)/g, '#2f3450')
      .replace(/color-mix\((?:[^()]|\([^()]*\))*\)/g, '#16161e')
      .replace(/radial-gradient\((?:[^()]|\([^()]*\))*\),\s*/g, '')
      .replace(/radial-gradient\((?:[^()]|\([^()]*\))*\)/g, 'none')
      .replace(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s+([^{]+)/g, (_m, sel) => {
        const s = sel.trim();
        return `html[data-native-transparency] ${s}, html[data-wallpaper-active] ${s}`;
      });
    style.textContent = sanitizedCss;
    doc.head.appendChild(style);

    doc.body.innerHTML = `
      <div class="ms-app mode-terminal">
        <aside class="ms-sidebar"><div class="sidebar-footer"></div></aside>
        <main class="ms-main"><div class="seam-workplane-viewport"></div></main>
      </div>
    `;

    const footer = doc.querySelector('.sidebar-footer');
    const wp = doc.querySelector('.seam-workplane-viewport');
    expect(doc.documentElement.hasAttribute('data-native-transparency')).toBe(true);
    expect(doc.documentElement.hasAttribute('data-backdrop-active')).toBe(true);
    expect(dom.window.getComputedStyle(footer).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(dom.window.getComputedStyle(wp).backgroundColor).toBe('rgba(0, 0, 0, 0)');

    Theme.setSurface({ mode: 'wallpaper', wallpaperSource: 'builtin', wallpaperId: 'aurora-starlight' });
    expect(doc.documentElement.hasAttribute('data-wallpaper-active')).toBe(true);
    expect(dom.window.getComputedStyle(footer).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(dom.window.getComputedStyle(wp).backgroundColor).toBe('rgba(0, 0, 0, 0)');

    Theme.setSurface({ mode: 'solid', transparency: 0 });
    doc.documentElement.removeAttribute('data-native-transparency');
    doc.documentElement.removeAttribute('data-wallpaper-active');
    expect(dom.window.getComputedStyle(footer).backgroundColor).toBe('rgb(22, 22, 30)');
    expect(dom.window.getComputedStyle(wp).backgroundColor).toBe('rgb(26, 27, 38)');
  });

  it('defines dark and light Liquid Glass optical tokens, 135deg Fresnel rims, and calibrated blur variables', () => {
    const styleCss = readFileSync('plugins/ui/client/css/style.css', 'utf8');
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');

    for (const token of ['--glass-rim-gradient', '--glass-rim-active', '--glass-outer-stroke', '--glass-float-blur']) {
      expect(styleCss).toContain(token);
    }
    expect(styleCss).toContain('html[data-backdrop-active][data-color-scheme="light"]');
    expect(styleCss).toMatch(/@media \(prefers-reduced-transparency: reduce\)[\s\S]*--glass-float-blur:\s*0px/);

    expect(workbenchCss).toContain('.seam-pane:not(.is-locate-flash)::after');
    expect(workbenchCss).toContain('.seam-pane.is-active:not(.is-locate-flash)::after');
    expect(workbenchCss).toContain(':is(.seam-wing-card, .seam-deck-back, .seam-wp-sheet)::after');
    expect(workbenchCss).toContain('.seam-pane.is-locate-flash::after');
    expect(workbenchCss).toContain('transform-origin: right center');
    expect(workbenchCss).toContain('rotateY(-8deg)');
    expect(workbenchCss).toContain('rotateY(8deg)');
    expect(workbenchCss).toContain(':is(.seam-wing-card, .seam-deck-back, .seam-wp-sheet)[data-status]:not(.is-group-inner)::before');
    expect(workbenchCss).toContain('html:is([data-native-transparency], [data-wallpaper-active])[data-color-scheme="light"] :is(.seam-wing-card, .seam-deck-back, .seam-wp-sheet)');
    expect(workbenchCss).toContain('html[data-backdrop-active] .seam-deck-back:not(:hover, :focus-within) .seam-deck-body {\n  opacity: 0.62;');
    expect(workbenchCss).toContain('#lp-view-popover:not([hidden])');

    const Theme = loadTheme('tokyo-night');
    const root = dom.window.document.documentElement;
    Theme.setSurface({ mode: 'wallpaper', blurRadius: 14 });
    expect(parseInt(root.style.getPropertyValue('--anymux-sidebar-blur'), 10)).toBeGreaterThanOrEqual(16);
    expect(parseInt(root.style.getPropertyValue('--anymux-float-blur'), 10)).toBeGreaterThanOrEqual(22);

    Theme.applyWebPreset('clear');
    expect(root.style.getPropertyValue('--anymux-sidebar-blur')).toBe('0px');
    expect(root.style.getPropertyValue('--anymux-float-blur')).toBe('0px');
  });

  it('preserves 3-tier text & semantic blue tokens, light raised surfaces, glass scoping, and reduced-transparency cascades', () => {
    const styleCss = readFileSync('plugins/ui/client/css/style.css', 'utf8');
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');
    const blocksCss = readFileSync('plugins/ui/client/css/blocks.css', 'utf8');
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const fpCss = readFileSync('plugins/files/client/css/file-preview-workspace.css', 'utf8');
    const managedCss = readFileSync('plugins/managed-resources/client/css/managed-resources.css', 'utf8');

    // P0-1: workspace.css must not clobber --text-secondary, --text-muted, or --accent-blue
    expect(workspaceCss).not.toMatch(/--text-secondary\s*:\s*var\(--workspace-muted\)/);
    expect(workspaceCss).not.toMatch(/--text-muted\s*:\s*var\(--workspace-muted/);
    expect(workspaceCss).not.toMatch(/--accent-blue\s*:\s*var\(--workspace-accent\)/);

    // P0-2: light theme raised surfaces mix toward white, not dark ink
    expect(styleCss).toMatch(/html\[data-color-scheme="light"\][\s\S]*--ui-surface-raised:\s*color-mix\([^;]*#ffffff/);

    // P0-3: sidebar context menu uses ID selector and context-menu z-index layer
    expect(workspaceCss).not.toContain('.ms-sidebar-context-menu');
    expect(workspaceCss).toContain('#ms-sidebar-context-menu');
    expect(styleCss).toMatch(/#ms-sidebar-context-menu\s*\{[\s\S]*z-index:\s*var\(--z-context-menu,\s*14000\)/);

    // P0-4: outer #perf-panel wrapper excluded from glass card blur; inner cards included
    expect(styleCss).toContain('.ms-app .pp-card:not(#perf-panel)');
    for (const cls of ['.ms-app .pp-host-badge', '.ms-app .ah-source-card', '.ms-app .ah-profile-card', '.ms-app .ah-usage-card', '.ms-app .ss-card', '.ms-app .ah-activity-list', '.ms-app .ah-current-profile']) {
      expect(styleCss).toContain(cls);
    }

    // P0-5: Claude & Codex icons use theme-compiled orange and cyan tokens
    expect(workbenchCss).toContain('.pane-proc-ico.is-claude { color: var(--accent-orange');
    expect(workbenchCss).toContain('.pane-proc-ico.is-codex { color: var(--accent-cyan');

    // P0-6: reduced-transparency cascade sits at the end of blocks.css after glass rules
    const blocksGlassIdx = blocksCss.indexOf('/* --- native glass');
    const blocksReducedIdx = blocksCss.lastIndexOf('@media (prefers-reduced-transparency: reduce)');
    expect(blocksReducedIdx).toBeGreaterThan(blocksGlassIdx);
    expect(blocksReducedIdx).toBeGreaterThan(blocksCss.indexOf('.blk-mode-sheet'));

    // P1-3: no nested backdrop-filter on diff filehead or markdown pre; 767px breakpoint aligned
    expect(blocksCss).not.toMatch(/\.blk-diff-filehead\s*\{[^}]*backdrop-filter:/);
    expect(fpCss).not.toMatch(/\.fp-md-wrap pre\s*\{[^}]*backdrop-filter:/);
    expect(fpCss).not.toContain('max-width: 600px');

    // P1-4/P1-5/P1-6: theme-card custom props, light desktop mock, auto-modal, lp-view-popover gating, scoped managed-resources danger
    expect(workspaceCss).toContain('var(--tc-bg');
    expect(workspaceCss).toContain('var(--tc-border');
    expect(styleCss).toContain('html[data-color-scheme="light"] .apv-bg.is-desktop-mock');
    expect(styleCss).toContain('.ms-modal.auto-modal');
    expect(workbenchCss).toContain('html:not([data-backdrop-active]) #lp-view-popover');
    expect(workbenchCss).toContain(':where(.seam-wing-actions, .seam-group-member-row) .am-btn');
    expect(managedCss).not.toMatch(/(^|\n)\.ms-btn\.danger\b/);
  });

  it('preserves shared 3D cockpit perspective while keeping hover geometry stationary to prevent boundary jitter', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');

    expect(workbenchCss).toMatch(/\.seam-cockpit-wing\s*\{[^}]*perspective:\s*1100px/);
    expect(workbenchCss).not.toMatch(/\.seam-wing-group\s*\{[^}]*transform-style:\s*preserve-3d/);
    expect(workbenchCss).toContain('transform: rotateY(-8deg);');
    expect(workbenchCss).toContain('transform: rotateY(8deg);');
    expect(workbenchCss).toMatch(/\.seam-wing-card:is\(:hover, :focus-within\)\s*\{[^}]*z-index:\s*6/);
    expect(workbenchCss).toMatch(/\.seam-wing-group-wrap:is\(:hover, :focus-within\)\s*\{[^}]*z-index:\s*6/);

    for (const cls of ['.seam-wing-card', '.seam-wing-group-wrap', '.seam-wing-add-slot']) {
      const hoverRules = workbenchCss.match(new RegExp(`\\${cls}(?:::?[a-z-]+|\\([^)]*\\))*:[a-z-]*hover[^\\{]*\\{[^\\}]*\\}|\\${cls}:is\\([^)]*:hover[^)]*\\)[^\\{]*\\{[^\\}]*\\}`, 'g')) || [];
      for (const rule of hoverRules) {
        if (/::before\s*\{/.test(rule)) continue;
        expect(rule).not.toMatch(/transform\s*:/);
      }
    }
  });

  it('keeps card backdrop-filter active during .is-stage-transitioning to prevent color flashes across cards on pane switches', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const rule = workbenchCss.match(/\.is-stage-transitioning\s*:is\([\s\S]*?\)\s*\{[^}]*\}/)?.[0] || '';
    expect(rule).toContain('transition: none !important');
    expect(rule).not.toMatch(/backdrop-filter\s*:\s*none/i);
  });

  it('balances cockpit wing optical margins for 3D foreshortening and aligns glass add-slot corners', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    expect(workbenchCss).toMatch(/\.seam-cockpit-layout\s*\{[^}]*gap:\s*4px/);
    expect(workbenchCss).toMatch(/\.seam-cockpit-wing\s*\{[^}]*gap:\s*8px[^}]*padding:\s*2px 4px 10px 0/);
    expect(workbenchCss).toMatch(/\.seam-cockpit-layout\.wing-left\s+\.seam-cockpit-wing,\s*\.seam-cockpit-wing\.wing-side-left\s*\{\s*padding:\s*2px 0 10px 4px;\s*\}/);
    expect(workbenchCss).toMatch(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s*:is\(\.seam-wing-add-slot,\s*\.seam-wing-add-rail\)\s*\{\s*border-radius:\s*14px;\s*\}/);
  });

  it('highlights active cockpit wing cards and sidebar live strip items cleanly in standard and Liquid Glass themes', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');

    expect(workbenchCss).toContain('.seam-wing-card.is-active');
    expect(workbenchCss).toContain('.seam-wing-card.is-active .seam-wing-num');
    expect(workbenchCss).toContain('.seam-wing-card.is-pane-group.is-active .seam-group-count');
    expect(workbenchCss).toContain('.seam-group-member-row.is-active');
    expect(workbenchCss).toContain('.seam-edge-seg.is-active');
    expect(workbenchCss).toMatch(/html\[data-backdrop-active\]\s*:is\([^)]*\.seam-wing-card\.is-active[^)]*\)::after/);
    expect(workbenchCss).toContain('html[data-backdrop-active] .seam-wing-card.is-active');
    expect(workbenchCss).toContain('html[data-backdrop-active][data-color-scheme="light"] .seam-group-member-row.is-active');
    expect(workbenchCss).not.toMatch(/\.seam-wing-card\.is-active[^{]*\{[^}]*transform\s*:/);
    expect(workbenchCss).toContain('radial-gradient(120% 95% at 14% 0%');
    expect(workbenchCss).not.toContain('padding: 1.5px');

    expect(workspaceCss).toContain('.sb-live-item.is-active');
    expect(workspaceCss).toContain('.sb-live-strip:has(.sb-live-item.is-active)');
    expect(workspaceCss).toContain('radial-gradient(110% 130% at 15% 0%');
    expect(workspaceCss).not.toMatch(/\.sb-live-item\.is-active[^{]*\{[^}]*inset 0 0 0 1px/);
    expect(workspaceCss).toContain('.sb-live-item.is-active .sb-live-right::before');
    expect(workspaceCss).toContain('html[data-backdrop-active] .sb-live-item.is-active');
    expect(workspaceCss).toContain('html[data-backdrop-active][data-color-scheme="light"] .sb-live-item.is-active');
    expect(workspaceCss).not.toContain('inset 2px 0 0');
  });

  it('keeps cockpit wing cards non-shrinking so glass overflow:hidden never clips bottom metadata vertically', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    expect(workbenchCss).toMatch(/\.seam-wing-group\s*\{[^}]*flex:\s*none/);
    expect(workbenchCss).toMatch(/\.seam-wing-group-wrap\s*\{[^}]*flex:\s*none/);
    expect(workbenchCss).toMatch(/\.seam-wing-card\s*\{[^}]*flex:\s*none/);
  });
});

describe('wallpapers, glass engine, auto scheme, custom themes & typography', () => {
  it('exposes 12 built-in wallpapers and resolves theme-matched wallpapers automatically', () => {
    const Theme = loadTheme('aurora-starlight');
    const wallpapers = Theme.getBuiltInWallpapers();
    expect(wallpapers).toHaveLength(12);
    for (const theme of Theme.getThemeList()) {
      expect(wallpapers.some((w) => w.id === theme.defaultWallpaper)).toBe(true);
    }

    Theme.setWallpaper({ mode: 'builtin', followTheme: true });
    const root = dom.window.document.documentElement;
    expect(Theme.isWallpaperActive()).toBe(true);
    expect(Theme.isBackdropActive()).toBe(true);
    expect(Theme.getResolvedWallpaperUrl()).toBe('/wallpapers/aurora-starlight.webp');
    expect(root.hasAttribute('data-wallpaper-active')).toBe(true);
    expect(root.hasAttribute('data-backdrop-active')).toBe(true);
    expect(root.style.getPropertyValue('--anymux-wp-position')).toBe('50% 42%');
    expect(Theme.getTerminalTheme().background).toBe('rgba(0, 0, 0, 0)');
    const backdrop = dom.window.document.getElementById('anymux-wallpaper-backdrop');
    expect(backdrop).not.toBeNull();
    expect(backdrop.hidden).toBe(false);
    expect(backdrop.querySelector('.anymux-wp-image').style.backgroundImage).toContain('/wallpapers/aurora-starlight.webp');

    Theme.apply('misty-ink');
    expect(Theme.getResolvedWallpaperUrl()).toBe('/wallpapers/misty-ink.webp');
    expect(backdrop.querySelector('.anymux-wp-image').style.backgroundImage).toContain('/wallpapers/misty-ink.webp');

    Theme.apply('matterhorn-night');
    expect(root.style.getPropertyValue('--anymux-wp-position')).toBe('50% 24%');
    expect(root.style.getPropertyValue('--anymux-wp-position-portrait')).toBe('50% 50%');

    Theme.apply('aurora-starlight');
    Theme.setWallpaper({ mode: 'builtin', id: 'alpine-night' });
    expect(Theme.getWallpaper().followTheme).toBe(false);
    expect(Theme.getResolvedWallpaperUrl()).toBe('/wallpapers/alpine-night.webp');

    Theme.setWallpaper({ mode: 'none' });
    expect(Theme.isWallpaperActive()).toBe(false);
    expect(backdrop.hidden).toBe(true);
    expect(Theme.getTerminalTheme().background).toBe('#07191d');
  });

  it('applies glass presets, fine CSS variables, and rich native Material/Liquid Glass payloads', () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      runScripts: 'outside-only',
      url: 'https://anymux.test/',
    });
    dom.window.__anymuxTransparency = true;
    dom.window.__anymuxGlassEngine = 'material';
    dom.window.__anymuxLiquidGlass = true;
    const postMessage = vi.fn();
    dom.window.webkit = { messageHandlers: { anymuxAppearance: { postMessage } } };
    dom.window.eval(themeSource);
    const Theme = dom.window.Theme;

    expect(Theme.supportsMaterialEngine()).toBe(true);
    expect(Theme.supportsLiquidGlass()).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      engine: 'material',
      mode: 'none',
      colorScheme: 'dark',
    }));

    Theme.setSurface({ mode: 'desktop', nativeEngine: 'liquid-regular', transparency: 38, blurRadius: 34, saturation: 155 });
    expect(Theme.getWallpaper().mode).toBe('desktop');
    expect(Theme.getGlass().nativeEngine).toBe('liquid-regular');
    expect(Theme.getTransparency()).toBe(38);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'desktop',
      engine: 'liquid-regular',
      blurRadius: 34,
      saturation: 1.55,
    }));

    Theme.setGlass({ blurRadius: 40, noiseOpacity: 12, inactivePaneDim: 30 });
    const root = dom.window.document.documentElement;
    expect(root.style.getPropertyValue('--anymux-wp-blur')).toBe('40px');
    expect(root.style.getPropertyValue('--anymux-wp-noise-opacity')).toBe('0.120');
    expect(root.style.getPropertyValue('--anymux-pane-inactive-dim')).toBe('30%');
  });

  it('renders contextual zero-dead-control UI per surface mode, isolates 3 device slots, and supports zero-write preview', async () => {
    const Theme = loadTheme('tokyo-night');
    renderSettings();

    // Default mode is solid -> NO wallpaper grid, NO presets, NO blur sliders!
    expect(dom.window.document.getElementById('appearance-live-preview')).not.toBeNull();
    expect(dom.window.document.querySelector('.wallpaper-grid')).toBeNull();
    expect(dom.window.document.querySelector('.glass-preset-chip')).toBeNull();
    expect(dom.window.document.getElementById('surface-blurRadius')).toBeNull();
    // Card 3 inline vs collapsed details
    expect(dom.window.document.getElementById('typo-fontSize')).not.toBeNull();
    const termFine = dom.window.document.querySelector('[data-disclosure="terminal-fine"]');
    expect(termFine.open).toBe(false);
    expect(dom.window.document.getElementById('typo-inactivePaneDim')).not.toBeNull();

    // Switch to wallpaper mode -> renders photo theme cards + 4 Web presets + collapsed custom drawer
    Theme.setSurface({ mode: 'wallpaper' });
    renderSettings();
    expect(dom.window.document.querySelector('[data-disclosure="theme-advanced"]').open).toBe(false);
    expect(dom.window.document.querySelectorAll('.theme-card.has-photo').length).toBeGreaterThan(0);
    expect(dom.window.document.querySelectorAll('.wallpaper-card').length).toBe(13);
    expect(dom.window.document.querySelectorAll('.glass-preset-chip').length).toBe(4);
    expect(dom.window.document.getElementById('surface-transparency')).toBeNull();
    // Apply Web preset must NOT remove wallpaper
    Theme.applyWebPreset('mist');
    expect(Theme.getSurface().mode).toBe('wallpaper');
    expect(Theme.getSurface().webPreset).toBe('mist');
    expect(Theme.getSurface().blurRadius).toBe(14);

    // Zero-side-effect previewTheme / clearPreview preserves system mode & does not persist
    Theme.setLightThemeId('misty-ink');
    Theme.setDarkThemeId('aurora-starlight');
    Theme.setThemeMode('system');
    const savedBefore = dom.window.localStorage.getItem('anymux_appearance_v4');
    Theme.previewTheme('frost-peak');
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('frost-peak');
    expect(Theme.getThemeMode()).toBe('system');
    expect(dom.window.localStorage.getItem('anymux_appearance_v4')).toBe(savedBefore);
    Theme.clearPreview();
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('aurora-starlight');

    // Syncing a remote config with desktop mode on native does NOT clobber web slot
    const snap = Theme.getSnapshot();
    snap.themes.web.updatedAt = Date.now() + 60000;
    snap.themes.web.mode = 'manual';
    snap.themes.web.themeId = 'alpine-night';
    snap.surfaces.native.updatedAt = Date.now() + 60000;
    snap.surfaces.native.mode = 'desktop';
    snap.surfaces.native.transparency = 35;
    snap.surfaces.web.updatedAt = Date.now() + 60000;
    snap.surfaces.web.mode = 'wallpaper';
    snap.surfaces.web.wallpaperSource = 'builtin';
    snap.surfaces.web.wallpaperId = 'alpine-night';
    dom.window.Api = {
      get: vi.fn(async () => ({ config: snap, customWallpapers: [] })),
      put: vi.fn(async () => ({})),
    };
    await Theme.syncFromServer();
    expect(Theme.getCurrent()).toBe('alpine-night');
    expect(Theme.getDeviceProfileKey()).toBe('web');
    expect(Theme.getSurface().mode).toBe('wallpaper');
    expect(Theme.getSurface().wallpaperId).toBe('alpine-night');
  });

  it('switches automatically between light and dark themes when system color scheme changes', () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      runScripts: 'outside-only',
      url: 'https://anymux.test/',
    });
    let lightMatches = false;
    const listeners = [];
    dom.window.matchMedia = vi.fn((query) => ({
      get matches() { return String(query).includes('prefers-color-scheme') ? lightMatches : false; },
      addEventListener: (_evt, cb) => listeners.push(cb),
    }));
    dom.window.eval(themeSource);
    const Theme = dom.window.Theme;

    Theme.setLightThemeId('frost-peak');
    Theme.setDarkThemeId('alpine-night');
    Theme.setThemeMode('system');
    expect(Theme.getCurrent()).toBe('alpine-night');

    lightMatches = true;
    listeners.forEach((cb) => cb({ matches: true }));
    expect(Theme.getCurrent()).toBe('frost-peak');
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('frost-peak');
  });

  it('enforces WCAG contrast on custom accent overrides and supports custom theme JSON import/export/delete', () => {
    const Theme = loadTheme('tokyo-night');
    Theme.setAccentOverride('#1d1e2b');
    const accent = dom.window.document.documentElement.style.getPropertyValue('--workspace-accent');
    const bg = dom.window.document.documentElement.style.getPropertyValue('--workspace-bg');
    expect(contrastRatio(channels(accent), channels(bg))).toBeGreaterThanOrEqual(4.5);

    const imported = Theme.importThemeJson(JSON.stringify({
      name: 'Midnight Jade',
      terminal: {
        background: '#0f1715',
        foreground: '#dbeae4',
        blue: '#4fd1c5',
        green: '#68d391',
      },
    }));
    expect(imported.id).toBe('custom-midnight-jade');
    expect(Theme.getCurrent()).toBe('custom-midnight-jade');
    expect(Theme.getThemeList().some((t) => t.id === 'custom-midnight-jade')).toBe(true);

    const exported = JSON.parse(Theme.exportThemeJson('custom-midnight-jade'));
    expect(exported.name).toBe('Midnight Jade');
    expect(exported.ui['--workspace-bg']).toBe('#0f1715');

    expect(Theme.deleteCustomTheme('custom-midnight-jade')).toBe(true);
    expect(Theme.getCurrent()).toBe('aurora-starlight');

    // Light custom themes must resolve the light default wallpaper (misty-ink), not aurora-starlight.
    const lightCustom = Theme.importThemeJson(JSON.stringify({
      name: 'Paper Daylight',
      terminal: {
        background: '#faf8f4',
        foreground: '#22201d',
        blue: '#1b5fa8',
        green: '#2b6e3f',
      },
    }));
    expect(lightCustom.colorScheme).toBe('light');
    expect(lightCustom.defaultWallpaper).toBe('misty-ink');
    expect(lightCustom.colors['--accent-orange']).toMatch(/^#[0-9a-f]{6}$/i);
    expect(lightCustom.colors['--ui-on-accent']).toBe('#ffffff');
    expect(Theme.deleteCustomTheme(lightCustom.id)).toBe(true);
  });

  it('supports matched per-theme optical surface presets, wallpaperFollow, and custom surface persistence', () => {
    const Theme = loadTheme();
    const customA = Theme.importThemeJson({
      name: 'Optic A',
      defaultWallpaper: 'alpine-night',
      defaultSurface: { wallpaperBrightness: 76, blurRadius: 9, saturation: 124, brightness: 100, noiseOpacity: 2, sidebarTint: 26, terminalTint: 60 },
      terminal: { background: '#101820', foreground: '#e8eff5', blue: '#7ab4e8' },
    });
    const customB = Theme.importThemeJson({
      name: 'Optic B',
      defaultWallpaper: 'misty-ink',
      defaultSurface: { wallpaperBrightness: 112, blurRadius: 6, saturation: 108, brightness: 100, noiseOpacity: 1, sidebarTint: 34, terminalTint: 68 },
      terminal: { background: '#f2f4f7', foreground: '#1e242c', blue: '#2e5d8c' },
    });
    Theme.apply(customA.id);
    Theme.setSurface({ mode: 'wallpaper' });
    const root = dom.window.document.documentElement;
    expect(Theme.getSurface().webPreset).toBe('matched');
    expect(root.style.getPropertyValue('--anymux-wp-blur')).toBe('9px');
    expect(root.style.getPropertyValue('--anymux-wp-brightness')).toBe('76%');

    // Previewing customB shows its matched optical tuning without mutating saved state
    Theme.previewTheme(customB.id);
    expect(root.style.getPropertyValue('--anymux-wp-blur')).toBe('6px');
    expect(Theme.getSurface().blurRadius).toBe(9);
    Theme.clearPreview();
    expect(root.style.getPropertyValue('--anymux-wp-blur')).toBe('9px');

    // Switching with wallpaperFollow overrides a manual built-in wallpaper and applies matched optics
    Theme.setSurface({ wallpaperSource: 'builtin', wallpaperId: 'matterhorn-night', webPreset: 'clear' });
    Theme.apply(customB.id, { wallpaperFollow: true });
    expect(Theme.getSurface().wallpaperSource).toBe('follow');
    expect(Theme.getSurface().webPreset).toBe('matched');
    expect(Theme.getSurface().terminalTint).toBe(68);
    expect(Theme.getResolvedWallpaperUrl()).toBe('/wallpapers/misty-ink.webp');

    // Dragging one slider transitions matched -> custom while keeping the other matched optics intact
    Theme.setSurface({ blurRadius: 15 });
    expect(Theme.getSurface().webPreset).toBe('custom');
    expect(Theme.getSurface().blurRadius).toBe(15);
    expect(Theme.getSurface().terminalTint).toBe(68);
  });

  it('bounds terminal typography, syncs with server timestamps, and renders upgraded appearance settings', async () => {
    const Theme = loadTheme('tokyo-night');
    const typoListener = vi.fn();
    dom.window.document.addEventListener('tmux-typography-change', typoListener);
    Theme.setTerminalTypography({ fontSize: 16, lineHeight: 1.45, cursorStyle: 'bar', cursorBlink: false, panePadding: 10 });
    expect(typoListener).toHaveBeenCalledOnce();
    expect(Theme.getTerminalTypography()).toEqual({
      fontSize: 16,
      lineHeight: 1.45,
      cursorStyle: 'bar',
      cursorBlink: false,
      panePadding: 10,
      inactivePaneDim: 18,
    });
    expect(dom.window.document.documentElement.style.getPropertyValue('--terminal-pane-padding')).toBe('10px');

    const remoteConfig = Theme.getSnapshot();
    remoteConfig.updatedAt = Date.now() + 60000;
    remoteConfig.themes.web.updatedAt = remoteConfig.updatedAt;
    remoteConfig.themes.web.themeId = 'alpine-night';
    remoteConfig.surfaces.web.updatedAt = remoteConfig.updatedAt;
    remoteConfig.surfaces.web.mode = 'wallpaper';
    remoteConfig.surfaces.web.wallpaperSource = 'follow';
    remoteConfig.surfaces.web.wallpaperBrightness = 92;
    dom.window.Api = {
      get: vi.fn(async () => ({ config: remoteConfig, customWallpapers: [] })),
      put: vi.fn(async () => ({})),
    };
    await Theme.syncFromServer();
    expect(Theme.getCurrent()).toBe('alpine-night');
    expect(Theme.getWallpaper().mode).toBe('builtin');

    renderSettings();
    expect(dom.window.document.querySelectorAll('.wallpaper-card').length).toBeGreaterThanOrEqual(13);
    expect(dom.window.document.querySelectorAll('.glass-preset-chip').length).toBe(4);
    expect(dom.window.document.getElementById('typo-fontSize')).not.toBeNull();
  });

  it('isolates theme state per device profile across web, native, and Android mobile', async () => {
    const ThemeWeb = loadTheme('alpine-night');
    const putWeb = vi.fn(async () => ({}));
    const remoteForWeb = ThemeWeb.getSnapshot();
    remoteForWeb.themes.mobile = { updatedAt: Date.now() + 60000, mode: 'manual', themeId: 'misty-ink', lightThemeId: 'misty-ink', darkThemeId: 'aurora-starlight', accentOverride: null };
    dom.window.Api = {
      get: vi.fn(async () => ({ config: remoteForWeb, customWallpapers: [] })),
      put: putWeb,
    };
    await ThemeWeb.syncFromServer();
    // Newer mobile theme on server does NOT alter web theme.
    expect(ThemeWeb.getCurrent()).toBe('alpine-night');

    ThemeWeb.apply('matterhorn-night');
    await ThemeWeb.saveToServer();
    expect(putWeb).toHaveBeenCalledOnce();
    const sentWeb = putWeb.mock.calls[0][1];
    expect(Object.keys(sentWeb.themes)).toEqual(['web']);
    expect(Object.keys(sentWeb.surfaces)).toEqual(['web']);
    expect(sentWeb.themes.web.themeId).toBe('matterhorn-night');

    dom.window.close();
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      runScripts: 'outside-only',
      url: 'https://anymux.test/',
    });
    Object.defineProperty(dom.window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 AnymuxAndroid/1.0',
      configurable: true,
    });
    // Seed a legacy v3 key to verify migration only stamps mobile.updatedAt and never pushes web/native.
    dom.window.localStorage.setItem('anymux_appearance_v3', JSON.stringify({
      version: 3,
      updatedAt: 5000,
      themeUpdatedAt: 5000,
      theme: { mode: 'manual', themeId: 'misty-ink', lightThemeId: 'misty-ink', darkThemeId: 'aurora-starlight', accentOverride: null, customThemes: [] },
      surfaces: { mobile: { updatedAt: 5000, mode: 'solid' } },
    }));
    dom.window.eval(themeSource);
    const ThemeAndroid = dom.window.Theme;
    expect(ThemeAndroid.getDeviceProfileKey()).toBe('mobile');
    expect(ThemeAndroid.getCurrent()).toBe('misty-ink');
    const snapAndroid = ThemeAndroid.getSnapshot();
    expect(snapAndroid.themes.mobile.updatedAt).toBe(5000);
    expect(snapAndroid.themes.web.updatedAt).toBe(0);
    expect(snapAndroid.themes.native.updatedAt).toBe(0);

    const putMobile = vi.fn(async () => ({}));
    const remoteForMobile = ThemeAndroid.getSnapshot();
    remoteForMobile.themes.mobile.updatedAt = 0;
    remoteForMobile.themes.web = { updatedAt: 9999999, mode: 'manual', themeId: 'geminid-pier', lightThemeId: 'misty-ink', darkThemeId: 'aurora-starlight', accentOverride: null };
    remoteForMobile.themes.native = { updatedAt: 9999999, mode: 'manual', themeId: 'matterhorn-night', lightThemeId: 'misty-ink', darkThemeId: 'aurora-starlight', accentOverride: null };
    dom.window.Api = {
      get: vi.fn(async () => ({ config: remoteForMobile, customWallpapers: [] })),
      put: putMobile,
    };
    await ThemeAndroid.syncFromServer();
    expect(ThemeAndroid.getCurrent()).toBe('misty-ink');
    expect(putMobile).toHaveBeenCalledOnce();
    const sentMobile = putMobile.mock.calls[0][1];
    expect(Object.keys(sentMobile.themes)).toEqual(['mobile']);
    expect(Object.keys(sentMobile.surfaces)).toEqual(['mobile']);

    // Non-persisting apply must not mutate storage or schedule server save.
    const storedBefore = dom.window.localStorage.getItem('anymux_appearance_v4');
    putMobile.mockClear();
    ThemeAndroid.apply('fuji-clouds', { persist: false, sync: false });
    expect(dom.window.document.documentElement.getAttribute('data-theme')).toBe('fuji-clouds');
    expect(dom.window.localStorage.getItem('anymux_appearance_v4')).toBe(storedBefore);
    expect(putMobile).not.toHaveBeenCalled();
  });

  it('memoizes compiled themes with accentOverride, caches getOpaqueTerminalTheme, avoids hot matchMedia calls, and omits solid chromeless blur', () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      runScripts: 'outside-only',
      url: 'https://anymux.test/',
    });
    const listenersByQuery = new Map();
    let isMobileWidth = false;
    const matchMediaSpy = vi.fn((query) => {
      const q = String(query);
      const mql = {
        media: q,
        get matches() { return q.includes('max-width: 767px') ? isMobileWidth : false; },
        addEventListener: (_evt, cb) => {
          if (!listenersByQuery.has(q)) listenersByQuery.set(q, []);
          listenersByQuery.get(q).push(cb);
        },
      };
      return mql;
    });
    dom.window.matchMedia = matchMediaSpy;
    dom.window.eval(themeSource);
    const Theme = dom.window.Theme;

    // Initial boot binds media listeners once; hot-path calls must not re-query matchMedia.
    matchMediaSpy.mockClear();
    Theme.setAccentOverride('#7aa2f7');
    const opaque1 = Theme.getOpaqueTerminalTheme();
    const opaque2 = Theme.getOpaqueTerminalTheme();
    expect(opaque2).toBe(opaque1);
    expect(Object.isFrozen(opaque1)).toBe(true);
    expect(matchMediaSpy).not.toHaveBeenCalled();

    // Changing accentOverride invalidates the compiled cache and reflects the new accent.
    Theme.setAccentOverride('#f7768e');
    const opaque3 = Theme.getOpaqueTerminalTheme();
    expect(opaque3).not.toBe(opaque1);
    expect(Theme.getOpaqueTerminalTheme()).toBe(opaque3);
    expect(matchMediaSpy).not.toHaveBeenCalled();

    // getTerminalTheme returns a fresh mutable clone without corrupting the cached opaque theme.
    const termCopy = Theme.getTerminalTheme();
    expect(termCopy).not.toBe(opaque3);
    termCopy.blue = '#000000';
    expect(Theme.getOpaqueTerminalTheme().blue).toBe(opaque3.blue);

    // Media query 'change' listener updates cached device profile without polling matchMedia.
    expect(Theme.getDeviceProfileKey()).toBe('web');
    isMobileWidth = true;
    for (const [q, cbs] of listenersByQuery.entries()) {
      if (q.includes('max-width: 767px')) cbs.forEach((cb) => cb({ matches: true }));
    }
    expect(Theme.getDeviceProfileKey()).toBe('mobile');
    expect(matchMediaSpy).not.toHaveBeenCalled();

    // Lazy built-in compilation still exposes all 12 themes identically via getThemeList().
    expect(Theme.getThemeList().map((t) => t.id)).toHaveLength(12);

    // Solid-mode .seam-chromeless-bar must not trigger backdrop-filter GPU readback over live terminal canvases.
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const styleCss = readFileSync('plugins/ui/client/css/style.css', 'utf8');
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');
    const layoutPickerJs = readFileSync('plugins/layouts/client/js/layout-picker.js', 'utf8');
    const chromelessBlock = workbenchCss.match(/^\.seam-chromeless-bar\s*\{[\s\S]*?\n\}/m)?.[0] || '';
    expect(chromelessBlock).toContain('position: absolute;');
    expect(chromelessBlock).not.toContain('backdrop-filter');

    // Phase 1 compositor overhaul invariants: no xor masks, no card-level backdrop-filter at rest, capped <= 16px transient blur.
    for (const src of [workbenchCss, styleCss, workspaceCss, layoutPickerJs]) {
      expect(src).not.toMatch(/mask-composite\s*:\s*(?:xor|exclude)/);
    }
    const cardGlassRules = [
      workbenchCss.match(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s*:is\(\.seam-wing-card,\s*\.seam-deck-back,\s*\.seam-wp-sheet\)\s*\{[^}]*\}/)?.[0] || '',
      workbenchCss.match(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s*\.seam-wing-group-wrap::before\s*\{[^}]*\}/)?.[0] || '',
      workbenchCss.match(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s*:is\(\.seam-wing-add-slot,\s*\.seam-wing-add-rail,\s*\.seam-deck-add-cap,\s*\.seam-ribbon-add-col\)\s*\{[^}]*\}/)?.[0] || '',
      workbenchCss.match(/html:is\(\[data-native-transparency\],\s*\[data-wallpaper-active\]\)\s*\.seam-deck-front\s*>\s*:is\(\.seam-pane,\s*\.seam-split\)\s*\{[^}]*\}/)?.[0] || '',
    ];
    for (const rule of cardGlassRules) {
      expect(rule.length).toBeGreaterThan(0);
      expect(rule).not.toContain('backdrop-filter');
    }
    for (const m of workbenchCss.matchAll(/backdrop-filter:\s*blur\((?:var\([^)]*,\s*)?(\d+)px\)/g)) {
      expect(Number(m[1])).toBeLessThanOrEqual(16);
    }
    expect(styleCss).toContain('html[data-native-transparency]');
    expect(styleCss).not.toMatch(/\.anymux-wp-noise\s*\{[^}]*mix-blend-mode:\s*overlay/);
    expect(workbenchCss).toContain('.is-stage-transitioning :is(.seam-stage-dot, .am-spinner, .sb-win-pill, .wb-spinner) { animation-play-state: paused !important; }');
    expect(workbenchCss).toContain('.is-stage-transitioning :is(.seam-stage-spinner, .seam-wing-card::before) { animation-play-state: paused !important; }');
    expect(workbenchCss).not.toContain('stroke-dashoffset');
  });

  it('styles all 8 agent states and question/plan variants consistently across stage cards, edge strip, minimap, and Liquid Glass themes', () => {
    const workbenchCss = readFileSync('plugins/workbench/client/css/workbench.css', 'utf8');
    const workspaceCss = readFileSync('plugins/ui/client/css/workspace.css', 'utf8');

    for (const selector of [
      '.seam-stage-dot.needs_you.is-question',
      '.seam-stage-dot.monitoring',
      '.seam-stage-dot.unconfirmed',
      '.seam-stage-dot.interrupted',
      '[data-status="needs_you"].is-question:not(.is-group-inner)::before',
      '[data-status="monitoring"]:not(.is-group-inner)::before',
      '[data-status="unconfirmed"]:not(.is-group-inner)::before',
      '[data-status="interrupted"].is-unread:not(.is-group-inner)::before',
      '[data-status="needs_you"].is-question .seam-wing-verb',
      '.seam-wing-summary.is-question',
      '.seam-minimap-cell.is-question',
      '.seam-edge-seg.needs_you.is-question',
      '.seam-wing-card.is-needs-you.is-question',
      '.seam-wing-card[data-status="failed"]',
    ]) {
      expect(workbenchCss).toContain(selector);
    }
    expect(workbenchCss).toMatch(/\.seam-cockpit-wing:has\(\.seam-wing-card\.is-active\)[\s\S]*:not\(\[data-status="failed"\]\):not\(\[data-status="unconfirmed"\]\)/);
    expect(workspaceCss).toContain('.sb-live-dot.is-question');
    expect(workspaceCss).toMatch(/html\[data-color-scheme="light"\][\s\S]*--agent-monitoring:/);
  });
});
