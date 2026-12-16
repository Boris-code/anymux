import { indexSource as composedIndex } from '../helpers/pages.js';
import { repoPath } from '../../lib/paths.js';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as fontkit from 'fontkit';

describe('terminal font configuration', () => {
  it('uses the bundled Maple Mono build in both terminal entry points', () => {
    const sources = [
      readFileSync(resolve(import.meta.dirname, '../../plugins/terminal/client/js/terminal.js'), 'utf8'),
      readFileSync(resolve(import.meta.dirname, '../../plugins/terminal/client/terminal.html'), 'utf8'),
    ];

    for (const source of sources) {
      expect(source).toContain("'Anymux Mono', 'Maple Mono NF CN'");
      expect(source).toContain("fontFamily: 'monospace'");
      // Only the core slice is awaited, and only briefly.
      expect(source).toContain('TerminalFonts.coreReady(');
      expect(source).toContain('TerminalFonts.ensure(');
    }
  });

  it('ships the bundled faces as unicode-range slices and preloads only the small core', () => {
    const publicDir = resolve(import.meta.dirname, '../../plugins/terminal/client');
    const fontCss = readFileSync(resolve(publicDir, 'css/terminal-fonts.css'), 'utf8');
    const data = readFileSync(resolve(publicDir, 'js/terminal-fonts-data.js'), 'utf8');
    const license = readFileSync(resolve(publicDir, 'fonts/OFL-MapleMono.txt'), 'utf8');
    const slices = JSON.parse(data.slice(data.indexOf('{'), data.lastIndexOf('}') + 1));

    // The main page is composed: its preloads come from the terminal plugin's page.json.
    for (const html of [composedIndex(), readFileSync(resolve(publicDir, 'terminal.html'), 'utf8')]) {
      for (const weight of ['400', '700']) {
        const core = slices.core[weight];
        expect(html).toContain(`rel="preload" href="/fonts/amm/${core}"`);
        const file = readFileSync(resolve(publicDir, 'fonts/amm', core));
        expect(file.subarray(0, 4).toString('ascii')).toBe('wOF2');
        expect(file.length).toBeLessThan(120_000);
        expect(fontCss).toContain(`/fonts/amm/${core}`);
      }
      // The full multi-megabyte faces are never preloaded again.
      expect(html).not.toContain('AnymuxMono-Regular.woff2');
      expect(html).not.toContain('AnymuxMono-Bold.woff2');
    }
    expect(fontCss).toMatch(/font-family: 'Anymux Mono'[\s\S]*unicode-range: U\+/);
    for (const slice of slices.slices) {
      for (const name of Object.values(slice.files)) {
        expect(readFileSync(resolve(publicDir, 'fonts/amm', name)).subarray(0, 4).toString('ascii')).toBe('wOF2');
      }
    }
    // The 3755 common hanzi are spread over the han-a slices, declared last so they win.
    const common = slices.slices.filter((s) => s.id.startsWith('han-a'));
    expect(common.reduce((n, s) => n + [...s.chars].length, 0)).toBe(3755);
    expect(slices.slices.at(-1).id).toMatch(/^han-a/);
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });

  it('ships exact 0.600em monospace symbol supplement faces covering ⌘ and preloads them in coreReady', async () => {
    const publicDir = resolve(import.meta.dirname, '../../plugins/terminal/client');
    const fontCss = readFileSync(resolve(publicDir, 'css/terminal-fonts.css'), 'utf8');
    const symLicense = readFileSync(resolve(publicDir, 'fonts/OFL-JetBrainsMono.txt'), 'utf8');
    expect(symLicense).toContain('SIL OPEN FONT LICENSE Version 1.1');

    const symMatches = [...fontCss.matchAll(/url\('\/fonts\/amm\/(amm-(400|700)-sym\.[a-f0-9]+\.woff2)'\)/g)];
    expect(symMatches.map((m) => m[2]).sort()).toEqual(['400', '700']);
    expect(fontCss).toContain('U+2318');

    for (const [, fileName] of symMatches) {
      const fullPath = resolve(publicDir, 'fonts/amm', fileName);
      const raw = readFileSync(fullPath);
      expect(raw.subarray(0, 4).toString('ascii')).toBe('wOF2');
      expect(raw.length).toBeLessThan(12_000);
      const font = fontkit.openSync(fullPath);
      expect(font.unitsPerEm).toBe(1000);
      for (const cp of [0x2318, 0x2303, 0x2325, 0x2338, 0x238B, 0x23CE]) {
        expect(font.hasGlyphForCodePoint(cp)).toBe(true);
        const glyph = font.glyphForCodePoint(cp);
        expect(glyph.advanceWidth).toBe(600);
        expect(glyph.bbox.maxX).toBeLessThanOrEqual(630);
      }
    }

    const fontsJs = readFileSync(resolve(publicDir, 'js/terminal-fonts.js'), 'utf8');
    const loadedCalls = [];
    const window = {};
    const document = {
      fonts: {
        add() {},
        load: (spec, text) => {
          loadedCalls.push({ spec, text });
          return Promise.resolve([{}]);
        },
      },
    };
    new Function('window', 'document', fontsJs + '\nwindow.TerminalFonts = TerminalFonts;')(window, document);
    expect(await window.TerminalFonts.coreReady(0)).toBe(true);
    expect(loadedCalls.some((c) => c.spec.startsWith('400 ') && c.text === '\u2318')).toBe(true);
    expect(loadedCalls.some((c) => c.spec.startsWith('700 ') && c.text === '\u2318')).toBe(true);
  });

  it('restores macOS text rendering only inside the Swift shell', () => {
    const styleSource = readFileSync(
      resolve(import.meta.dirname, '../../plugins/ui/client/css/style.css'),
      'utf8',
    );
    const webViewSource = readFileSync(
      repoPath('macos/Anymux/Sources/Anymux/PanelWebView.swift'),
      'utf8',
    );

    expect(webViewSource).toMatch(/classList\.add\(['"]tmux-native-shell['"](?:,|\))/);
    expect(styleSource).toMatch(/html\.tmux-native-shell body\s*\{[\s\S]*?-webkit-font-smoothing:\s*auto/);
  });

  it('opens the standalone terminal window at the final size too', () => {
    const page = readFileSync(resolve(import.meta.dirname, '../../plugins/terminal/client/terminal.html'), 'utf8');
    expect(page).not.toContain('firstWrite');
    expect(page).toContain('fontSettled.then(connect)');
    // Without these the server attaches at 80x24 and a resize then replaces the client.
    expect(page).toMatch(/'\?cols=' \+ encodeURIComponent\(term\.cols\) \+ '&rows=' \+ encodeURIComponent\(term\.rows\)/);
    const connect = page.slice(page.indexOf('function connect()'), page.indexOf('new WebSocket(wsUrl)'));
    expect(connect).toContain('fitAddon.fit()');
  });

  it('rebuilds the WebGL glyph atlas after the bundled font finishes loading', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../plugins/terminal/client/js/terminal.js'), 'utf8');
    const fontReady = source.indexOf('var rendererReady = _coreFontWait().then');

    expect(fontReady).toBeGreaterThan(-1);
    expect(source.indexOf('term.loadAddon(webglAddon)')).toBeGreaterThan(fontReady);
    expect(source.indexOf('term.options.fontFamily = TERMINAL_FONT_FAMILY', fontReady)).toBeGreaterThan(fontReady);
    expect(source.indexOf('term.options.fontFamily = TERMINAL_FONT_FAMILY', fontReady))
      .toBeLessThan(source.indexOf('term.loadAddon(webglAddon)'));
    expect(source.indexOf('term.clearTextureAtlas()', fontReady)).toBeGreaterThan(fontReady);
    expect(source.indexOf('term.refresh(0, term.rows - 1)', fontReady)).toBeGreaterThan(fontReady);
    expect(source.slice(fontReady, source.indexOf('\n  }', fontReady)))
      .toContain('terminalState.term !== term');
  });
});
