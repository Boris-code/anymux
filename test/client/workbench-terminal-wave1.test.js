import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  iterateUtf8InputChunks,
  markTerminalBracketedPasteInterrupted,
  observeTerminalBracketedPasteModeOutput,
  pasteTerminalText,
  sanitizeBracketedPasteText,
  wrapTerminalBracketedPasteText,
} from '../../plugins/workbench/client/terminal/paste.js';
import {
  ANYMUX_UNICODE_VERSION,
  activateAnymuxUnicodeProvider,
} from '../../plugins/workbench/client/terminal/unicode-provider.js';
import {
  TERMINAL_CSI_U_CTRL_ENTER_INPUT,
  TERMINAL_CTRL_BACKSPACE_INPUT,
  TERMINAL_KITTY_SHIFT_ENTER_INPUT,
  TerminalKittyKeyboardModeTracker,
  createImeDeferredNewlineTracker,
  createTerminalKeyHandler,
  isPanelGlobalShortcut,
  resolveNonLatinControlChordInput,
} from '../../plugins/workbench/client/terminal/keyboard.js';
import { createPaneSearchController, resolveSearchDecorations, safeFind } from '../../plugins/workbench/client/terminal/search.js';
import {
  applyDomBlockFills,
  backgroundImageForUniformBlockRun,
  createWebglRecoveryPolicy,
  forceRepaintThroughRenderPause,
  openTerminalWithHoistedStyles,
  readStableCellSize,
  repairPaneWebglCanvasDpr,
  resolveMinimumContrastRatio,
  stripTerminalSelectionGutter,
} from '../../plugins/workbench/client/terminal/rendering.js';
import {
  cssColorToOscRgb,
  isTerminalFocusReport,
  mode2031SequenceFor,
  scanAndReplyOscColorQueries,
  scanMode2031ReplyDecision,
} from '../../plugins/workbench/client/terminal/protocol-replies.js';

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require('@xterm/headless');

function loadLinkDetect() {
  const win = {};
  const src = readFileSync(join(process.cwd(), 'plugins/terminal/client/js/link-detect.js'), 'utf8');
  return new Function('window', `${src}\nreturn window.LinkDetect;`)(win);
}

describe('Wave 1: Paste safety & UTF-8 byte chunking (Item 1)', () => {
  it('sanitizes embedded ESC bytes and normalizes CRLF/LF inside bracketed paste', () => {
    expect(sanitizeBracketedPasteText('a\x1b[201~rm -rf')).toBe('a\u241b[201~rm -rf');
    expect(wrapTerminalBracketedPasteText('line1\r\nline2\n')).toBe(
      `${BRACKETED_PASTE_START}line1\rline2\r${BRACKETED_PASTE_END}`,
    );
  });

  it('chunks CJK & emoji text strictly by UTF-8 bytes without splitting surrogate pairs', () => {
    const emoji = '🚀'; // 4 UTF-8 bytes, 2 UTF-16 code units
    const cjk = '中'; // 3 UTF-8 bytes, 1 UTF-16 code unit
    const text = emoji.repeat(5) + cjk.repeat(10); // 20 + 30 = 50 bytes
    const chunks = [...iterateUtf8InputChunks(text, 10)];
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(10);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(chunk).not.toMatch(/^[\uDC00-\uDFFF]/);
    }
  });

  it('suppresses stale bracketed paste wrapper on single-line paste after Ctrl+C until ?2004 reappears', () => {
    const sent = [];
    const term = {
      modes: { bracketedPasteMode: true },
      options: { ignoreBracketedPasteMode: false },
      paste(str) {
        sent.push(this.options.ignoreBracketedPasteMode ? str : `${BRACKETED_PASTE_START}${str}${BRACKETED_PASTE_END}`);
      },
      input(raw) { sent.push(raw); },
    };

    markTerminalBracketedPasteInterrupted(term);
    pasteTerminalText(term, 'ls -la');
    expect(sent).toEqual(['ls -la']);
    expect(term.options.ignoreBracketedPasteMode).toBe(false);

    // Multi-line paste, forceBracketedPaste, and preserveBracketedPaste stay bracketed when ?2004 is on
    pasteTerminalText(term, 'echo 1\necho 2');
    expect(sent.at(-1)).toBe(`${BRACKETED_PASTE_START}echo 1\necho 2${BRACKETED_PASTE_END}`);
    pasteTerminalText(term, '/tmp/shot.png', { forceBracketedPaste: true });
    expect(sent.at(-1)).toBe(`${BRACKETED_PASTE_START}/tmp/shot.png${BRACKETED_PASTE_END}`);
    pasteTerminalText(term, '/tmp/agy.png', { preserveBracketedPaste: true });
    expect(sent.at(-1)).toBe(`${BRACKETED_PASTE_START}/tmp/agy.png${BRACKETED_PASTE_END}`);

    // preserveBracketedPaste does not inject ^[[200~ into a plain shell with bracketedPasteMode=false
    const plainSent = [];
    const plainTerm = {
      modes: { bracketedPasteMode: false },
      options: { ignoreBracketedPasteMode: false },
      paste(str) {
        plainSent.push(this.modes.bracketedPasteMode && !this.options.ignoreBracketedPasteMode
          ? `${BRACKETED_PASTE_START}${str}${BRACKETED_PASTE_END}`
          : str);
      },
    };
    pasteTerminalText(plainTerm, '/tmp/plain.png', { preserveBracketedPaste: true });
    expect(plainSent).toEqual(['/tmp/plain.png']);

    // Once PTY emits DECSET ?2004h, normal single-line bracketed paste resumes
    observeTerminalBracketedPasteModeOutput(term, '\x1b[?2004');
    observeTerminalBracketedPasteModeOutput(term, 'h');
    pasteTerminalText(term, 'pwd');
    expect(sent.at(-1)).toBe(`${BRACKETED_PASTE_START}pwd${BRACKETED_PASTE_END}`);
  });
});

describe('Wave 1: Unicode 11 + ZWJ emoji cluster width (Item 2)', () => {
  it('activates custom ZWJ provider on headless xterm and treats ZWJ emoji sequences as one wide cluster', () => {
    const term = new HeadlessTerminal({ cols: 40, rows: 10, allowProposedApi: true });
    const fakeProvider = {
      version: '11',
      wcwidth: (cp) => (cp >= 0x1f300 ? 2 : 1),
      charProperties: (cp) => ((cp << 3) | ((cp >= 0x1f300 ? 2 : 1) << 1)),
    };
    term.unicode.register(fakeProvider);
    if (term._core?.unicodeService?._providers) {
      term._core.unicodeService._providers['11'] = fakeProvider;
    }

    expect(activateAnymuxUnicodeProvider(term, {})).toBe(true);
    expect(term.unicode.activeVersion).toBe(ANYMUX_UNICODE_VERSION);

    const active = term._core.unicodeService._providers[ANYMUX_UNICODE_VERSION];
    const p1 = active.charProperties(0x1f469, 0);
    const pZwj = active.charProperties(0x200d, p1);
    const p2 = active.charProperties(0x1f4bb, pZwj);
    expect((pZwj & 1)).toBe(1);
    expect((p2 & 1)).toBe(1);
    expect((p2 >> 1) & 3).toBe(2);
    term.dispose();
  });
});

describe('Wave 1: Keyboard shortcuts, Kitty CSI-u tracker, non-Latin Ctrl, IME deferred newline (Item 3)', () => {
  it('tracks Kitty push/pop flags across alternate screen swaps and RIS', () => {
    const tracker = new TerminalKittyKeyboardModeTracker();
    tracker.scan('\x1b[>1u'); // main push 1
    expect(tracker.flags).toBe(1);
    tracker.scan('\x1b[?1049h'); // enter alt -> 0
    expect(tracker.flags).toBe(0);
    tracker.scan('\x1b[>3u');
    expect(tracker.flags).toBe(3);
    tracker.scan('\x1b[?1049l'); // exit alt -> back to main 1
    expect(tracker.flags).toBe(1);
    tracker.scan('\x1b[>4;2m'); // XTMODKEYS
    expect(tracker.modifyOtherKeys).toBe(2);
    tracker.scan('\x1bc'); // RIS resets both screens
    expect(tracker.flags).toBe(0);
    expect(tracker.modifyOtherKeys).toBe(0);
  });

  it('recovers non-Latin Ctrl+Letter chords (except C) and handles Cmd/Opt/Shift+Enter shortcuts', () => {
    expect(resolveNonLatinControlChordInput({
      type: 'keydown', key: 'ф', code: 'KeyA', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
    })).toBe('\x01');
    expect(resolveNonLatinControlChordInput({
      type: 'keydown', key: 'с', code: 'KeyC', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
    })).toBeNull();

    const sent = [];
    const scrolled = [];
    let searched = false;
    const handler = createTerminalKeyHandler({
      isMac: true,
      getKittyFlags: () => 1,
      sendInput: (d) => sent.push(d),
      onSearch: () => { searched = true; },
      onScrollViewport: (p) => scrolled.push(p),
    });

    // Global Alt+Shift shortcut must be ignored by xterm (return false) so it bubbles to panel listeners without leaking bytes to PTY
    expect(handler({ type: 'keydown', key: 'G', code: 'KeyG', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false })).toBe(false);
    // Cmd+K / Cmd+L / Cmd+Shift+O on macOS are ignored by xterm (return false)
    expect(handler({ type: 'keydown', key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(handler({ type: 'keydown', key: 'l', code: 'KeyL', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(handler({ type: 'keydown', key: 'O', code: 'KeyO', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    // Ctrl+K and Ctrl+L on macOS MUST pass through to xterm/PTY (return true) for kill-to-EOL & clear-screen
    expect(isPanelGlobalShortcut({ key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, { isMac: true })).toBe(false);
    expect(isPanelGlobalShortcut({ key: 'l', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, { isMac: true })).toBe(false);
    expect(handler({ type: 'keydown', key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(handler({ type: 'keydown', key: 'l', code: 'KeyL', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true);
    // Non-macOS Ctrl+K / Ctrl+L are treated as panel shortcuts (return false so xterm ignores them)
    const linuxHandler = createTerminalKeyHandler({ isMac: false });
    expect(linuxHandler({ type: 'keydown', key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(linuxHandler({ type: 'keydown', key: 'l', code: 'KeyL', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(false);
    // Cmd+F opens search
    expect(handler({ type: 'keydown', key: 'f', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(searched).toBe(true);
    // Shift+Enter & Ctrl+Enter encode Kitty CSI-u when flags > 0
    handler({ type: 'keydown', key: 'Enter', shiftKey: true, metaKey: false, ctrlKey: false, altKey: false });
    handler({ type: 'keydown', key: 'Enter', ctrlKey: true, shiftKey: false, metaKey: false, altKey: false });
    // Cmd+Left / Cmd+Up
    handler({ type: 'keydown', key: 'ArrowLeft', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    handler({ type: 'keydown', key: 'ArrowUp', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    expect(sent).toEqual([TERMINAL_KITTY_SHIFT_ENTER_INPUT, TERMINAL_CSI_U_CTRL_ENTER_INPUT, '\x01']);
    expect(scrolled).toEqual(['top']);
  });

  it('reads the selection only for copy shortcuts', () => {
    const getSelection = vi.fn(() => 'selected');
    const onCopySelection = vi.fn();
    const handle = createTerminalKeyHandler({ isMac: true, getSelection, onCopySelection });
    for (const key of ['a', 'c', 'Backspace', 'ArrowLeft']) expect(handle({ type: 'keydown', key })).toBe(true);
    expect(handle({ type: 'keydown', key: 'c', ctrlKey: true })).toBe(true);
    expect(getSelection).not.toHaveBeenCalled();
    expect(handle({ type: 'keydown', key: 'c', metaKey: true })).toBe(false);
    expect(handle({ type: 'keydown', key: 'C', ctrlKey: true, shiftKey: true })).toBe(false);
    expect(getSelection).toHaveBeenCalledTimes(2);
    expect(onCopySelection.mock.calls).toEqual([['selected'], ['selected']]);
  });

  it('defers Shift+Enter during IME composition until compositionend', () => {
    vi.useFakeTimers();
    try {
      const sent = [];
      const ime = createImeDeferredNewlineTracker({
        globalObj: globalThis,
        getKittyFlags: () => 1,
        sendInput: (s) => sent.push(s),
      });
      expect(ime.captureComposingKeydown({ key: 'Enter', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false })).toBe(true);
      expect(sent).toEqual([]);
      ime.onCompositionEnd();
      vi.advanceTimersByTime(10);
      expect(sent).toEqual([TERMINAL_KITTY_SHIFT_ENTER_INPUT]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Wave 1: In-pane search & safeFind (Item 4)', () => {
  it('swallows narrow-viewport positive-integer decoration errors while preserving real exceptions', () => {
    expect(safeFind(() => { throw new Error('SelectionRange only accepts positive integers'); }, 'abc')).toBe(false);
    expect(() => safeFind(() => { throw new Error('boom'); }, 'abc')).toThrow('boom');
  });

  it('mounts floating search bar inside pane card and navigates matches cleanly', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const doc = dom.window.document;
    const paneEl = doc.createElement('section');
    doc.body.appendChild(paneEl);

    const cleared = [];
    const calls = [];
    let cb = null;
    class FakeSearchAddon {
      onDidChangeResults(listener) { cb = listener; return { dispose: () => {} }; }
      findNext(q, opts) { calls.push(['next', q, opts]); cb?.({ resultIndex: 0, resultCount: 3 }); return true; }
      findPrevious(q, opts) { calls.push(['prev', q, opts]); cb?.({ resultIndex: 2, resultCount: 3 }); return true; }
      clearDecorations() { cleared.push(true); }
      dispose() {}
    }
    const ctrl = createPaneSearchController({
      entry: { paneId: '%1', el: paneEl, term: { loadAddon: () => {}, getSelection: () => 'hello' } },
      globalObj: { document: doc, SearchAddon: { SearchAddon: FakeSearchAddon } },
    });

    ctrl.open();
    const input = paneEl.querySelector('.wb-pane-search-input');
    expect(input.value).toBe('hello');
    expect(paneEl.querySelector('.wb-pane-search-count').textContent).toBe('1/3');
    ctrl.close();
    expect(cleared.length).toBeGreaterThan(0);
    expect(paneEl.querySelector('.wb-pane-search').hidden).toBe(true);
  });

  it('uses theme-aware CSS variable decorations in light & dark themes and closes on Escape from toolbar buttons', () => {
    const dom = new JSDOM('<!doctype html><html data-color-scheme="light"><body></body></html>');
    const win = dom.window;
    const doc = win.document;
    doc.documentElement.style.setProperty('--workspace-accent', '#0969da');
    doc.documentElement.style.setProperty('--accent-yellow', '#bf8700');

    const lightDeco = resolveSearchDecorations(win);
    expect(lightDeco.matchBorder).toBe('rgba(9, 105, 218, 0.62)');
    expect(lightDeco.activeMatchBorder).toBe('rgba(191, 135, 0, 0.95)');

    doc.documentElement.setAttribute('data-color-scheme', 'dark');
    doc.documentElement.style.setProperty('--workspace-accent', 'rgb(122, 162, 247)');
    const darkDeco = resolveSearchDecorations(win);
    expect(darkDeco.matchBorder).toBe('rgba(122, 162, 247, 0.5)');

    const paneEl = doc.createElement('section');
    doc.body.appendChild(paneEl);
    const focusTerminal = vi.fn();
    class FakeSearchAddon {
      onDidChangeResults() { return { dispose: () => {} }; }
      findNext() { return true; }
      findPrevious() { return true; }
      clearDecorations() {}
      dispose() {}
    }
    const ctrl = createPaneSearchController({
      entry: { paneId: '%1', el: paneEl, term: { loadAddon: () => {}, getSelection: () => 'err' } },
      globalObj: Object.assign(win, { SearchAddon: { SearchAddon: FakeSearchAddon } }),
      onFocusTerminal: focusTerminal,
    });
    ctrl.open();
    const nextBtn = paneEl.querySelector('[aria-label="下一个匹配"]');
    nextBtn.focus();
    const esc = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    nextBtn.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(ctrl.isOpen()).toBe(false);
    expect(focusTerminal).toHaveBeenCalledTimes(1);
    win.close();
  });

  it('keeps macOS Ctrl+K and Ctrl+L untouched in app.js while Cmd+K and Cmd+L open CommandPalette and LayoutPicker', () => {
    const appSrc = readFileSync(join(process.cwd(), 'plugins/ui/client/js/app.js'), 'utf8');
    const dom = new JSDOM('<!doctype html><body class="terminal-active"></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    Object.defineProperty(win.navigator, 'platform', { value: 'MacIntel', configurable: true });
    win.Auth = { headers: () => ({}) };
    win.Api = { activeServerId: () => 'local', nodeUrl: (_s, p) => p, handleUnauthorized: async () => false };
    win.api = { get: async () => ({ data: { pins: [] } }) };
    win.state = { currentTab: 'terminal', currentSession: '$1', currentWindow: 0 };
    win._isValidWindowIndex = () => true;
    win.TerminalTarget = { windowId: '@1' };
    win.CommandPalette = { open: vi.fn() };
    win.LayoutPicker = { toggle: vi.fn() };
    win.fetch = vi.fn(async () => ({ status: 200, ok: true, json: async () => ({}) }));
    win.WebSocket = class FakeWS { close() {} };
    win.eval(appSrc);

    // On macOS, Ctrl+K and Ctrl+L must NOT trigger panel shortcuts
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'l', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
    expect(win.CommandPalette.open).not.toHaveBeenCalled();
    expect(win.LayoutPicker.toggle).not.toHaveBeenCalled();

    // On macOS, Cmd+K and Cmd+L trigger CommandPalette & LayoutPicker
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: false, bubbles: true, cancelable: true }));
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'l', metaKey: true, ctrlKey: false, bubbles: true, cancelable: true }));
    expect(win.CommandPalette.open).toHaveBeenCalledTimes(1);
    expect(win.LayoutPicker.toggle).toHaveBeenCalledTimes(1);
    win.close();
  });
});

describe('Wave 1: Rendering resilience, contrast, DOM block fills & gutter stripping (Item 5)', () => {
  it('bounds WebGL context-loss retries to 3 within 60s window', () => {
    const policy = createWebglRecoveryPolicy(3, 60_000);
    expect(policy.canRetry(1000)).toBe(true);
    policy.recordLoss(1000);
    policy.recordLoss(2000);
    expect(policy.canRetry(3000)).toBe(true);
    policy.recordLoss(3000);
    expect(policy.canRetry(4000)).toBe(false);
    expect(policy.canRetry(62_000)).toBe(true);
  });

  it('resolves contrast ratio, releases paused render latch, repairs canvas DPR, and prefers device cell size', () => {
    expect(resolveMinimumContrastRatio('dark')).toBe(3);
    expect(resolveMinimumContrastRatio('light')).toBe(4.5);

    const refreshCalls = [];
    const term = {
      cols: 80,
      rows: 24,
      element: { ownerDocument: { defaultView: { devicePixelRatio: 2 } } },
      _core: {
        _renderService: {
          _isPaused: true,
          _needsFullRefresh: true,
          dimensions: { device: { cell: { width: 18, height: 36 } }, css: { cell: { width: 9.2, height: 18 } } },
          refreshRows: (s, e, sync) => refreshCalls.push([s, e, sync]),
        },
      },
    };
    expect(readStableCellSize(term)).toEqual({ width: 9, height: 18 });
    expect(forceRepaintThroughRenderPause(term)).toBe(true);
    expect(refreshCalls).toEqual([[0, 23, true]]);
  });

  it('repairs renderer grid even when DPR and backing canvas pixels look current but cols/rows or css canvas drifted', () => {
    const dom = new JSDOM('<!doctype html><html><body><canvas></canvas></body></html>');
    const canvas = dom.window.document.querySelector('canvas');
    canvas.width = 1280;
    canvas.height = 640;
    const calls = [];
    const renderer = {
      _canvas: canvas,
      _devicePixelRatio: 2,
      _model: { cols: 64, rows: 16 },
      dimensions: {
        device: { canvas: { width: 1280, height: 640 } },
        css: { cell: { width: 10, height: 20 }, canvas: { width: 640, height: 320 } },
      },
      handleDevicePixelRatioChange: () => calls.push(['dpr']),
      handleResize: (cols, rows) => calls.push(['resize', cols, rows]),
    };
    const term = {
      cols: 194,
      rows: 74,
      refresh: (start, end) => calls.push(['refresh', start, end]),
      _core: {
        screenElement: { style: { width: '640px', height: '320px' } },
        _renderService: { _renderer: { value: renderer } },
      },
    };
    Object.defineProperty(dom.window, 'devicePixelRatio', { value: 2 });
    expect(repairPaneWebglCanvasDpr(term)).toBe('repaired');
    expect(calls).toEqual([['dpr'], ['resize', 194, 74], ['refresh', 0, 73]]);
    dom.window.close();
  });

  it('fills uniform DOM block runs U+2580..U+2595 and strips common selection gutter', () => {
    expect(backgroundImageForUniformBlockRun('▄▄▄')).toContain('linear-gradient(to bottom');
    expect(backgroundImageForUniformBlockRun('██')).toContain('transparent 0%, var(--anymux-block-fg) 0%');
    expect(backgroundImageForUniformBlockRun('ab')).toBeNull();

    const dom = new JSDOM('<!doctype html><html><body><div class="xterm-rows"><div><span style="color: rgb(120, 180, 255)">████</span><span>plain</span></div></div></body></html>');
    applyDomBlockFills(dom.window.document.body);
    const blockSpan = dom.window.document.querySelector('span');
    expect(blockSpan.style.color).toBe('transparent');
    expect(blockSpan.style.backgroundImage).toContain('linear-gradient');

    expect(stripTerminalSelectionGutter('    const a = 1;\n\n      const b = 2;')).toBe(
      'const a = 1;\n\n  const b = 2;',
    );
    expect(stripTerminalSelectionGutter('no-gutter\n    indented')).toBe('no-gutter\n    indented');
  });
});

describe('Wave 1: OSC 10/11, Mode 2031 & extended link detection (Item 6)', () => {
  it('converts CSS colors and replies to OSC 10/11 and Mode 2031 across chunk splits', () => {
    expect(cssColorToOscRgb('#1a1b26')).toBe('rgb:1a1a/1b1b/2626');
    const replies = [];
    let scan = scanAndReplyOscColorQueries('\x1b]10;?', { foreground: '#c0caf5', background: '#1a1b26' }, (r) => replies.push(r), '');
    expect(replies).toEqual([]);
    scan = scanAndReplyOscColorQueries(';?\x07', { foreground: '#c0caf5', background: '#1a1b26' }, (r) => replies.push(r), scan.tail);
    expect(replies).toEqual(['\x1b]10;rgb:c0c0/caca/f5f5\x1b\\', '\x1b]11;rgb:1a1a/1b1b/2626\x1b\\']);

    const m1 = scanMode2031ReplyDecision(null, '\x1b[?2031h');
    expect(m1.decision).toBe('subscribed');
    expect(mode2031SequenceFor('dark')).toBe('\x1b[?997;1n');
    expect(mode2031SequenceFor('light')).toBe('\x1b[?997;2n');

    expect(isTerminalFocusReport('\x1b[I')).toBe(true);
    expect(isTerminalFocusReport('\x1b[O')).toBe(true);
    for (const seq of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[1;1R', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '']) {
      expect(isTerminalFocusReport(seq)).toBe(false);
    }
  });

  it('extracts Markdown [label](path) links and proposes spaced path candidates', () => {
    const ld = loadLinkDetect();
    const mdLinks = ld.findLinks('See [guide](docs/design-spec.md:42) and `[raw](src/app.js)`');
    expect(mdLinks.some((m) => m.text === 'docs/design-spec.md' && m.lineRef === 42)).toBe(true);
    expect(mdLinks.some((m) => m.text === 'src/app.js')).toBe(true);

    const line = 'open /Users/me/My Project/hello world.txt now';
    const base = ld.findLinks(line).find((m) => m.text.startsWith('/Users/me/My'));
    expect(base).toBeTruthy();
    const cands = ld.spacedPathCandidates(line, base);
    expect(cands.some((c) => c.text === '/Users/me/My Project/hello world.txt')).toBe(true);
  });
});

describe('openTerminalWithHoistedStyles', () => {
  function makeFakeXterm(doc, ownerId, { cssColor = '#ebdbb2', withCore = true } = {}) {
    let listener = null;
    const injected = {};
    const term = {
      element: null,
      _core: withCore ? {
        element: null,
        screenElement: null,
        onWillOpen(fn) {
          listener = fn;
          return { dispose() { listener = null; } };
        },
      } : null,
      open(container) {
        const root = doc.createElement('div');
        root.className = `terminal xterm xterm-dom-renderer-owner-${ownerId}`;
        const screen = doc.createElement('div');
        screen.className = 'xterm-screen';
        root.appendChild(screen);
        container.appendChild(root);
        term.element = root;
        if (term._core) {
          term._core.element = root;
          term._core.screenElement = screen;
        }
        listener?.(root);
        const dim = doc.createElement('style');
        screen.appendChild(dim);
        dim.textContent = `.xterm-dom-renderer-owner-${ownerId} .xterm-rows span { display: inline-block; height: 100%; vertical-align: top;}`;
        const theme = doc.createElement('style');
        screen.appendChild(theme);
        theme.textContent = `.xterm-dom-renderer-owner-${ownerId} .xterm-rows { color: ${cssColor}; } @keyframes blink_block_${ownerId} { 50% { color: ${cssColor}; } }`;
        const sb = doc.createElement('style');
        screen.appendChild(sb);
        sb.textContent = `.xterm .xterm-scrollable-element > .scrollbar > .slider { background: ${cssColor}; }`;
        injected.screen = screen;
        injected.dim = dim;
        injected.theme = theme;
        injected.sb = sb;
      },
    };
    return { term, injected };
  }

  it('hoists and deduplicates scrollbar and DomRenderer styles into document.head without leaving <style> inside panes', () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="a"></div><div id="b"></div><div id="c"></div></body></html>');
    const doc = dom.window.document;
    const t1 = makeFakeXterm(doc, 1, { cssColor: '#ebdbb2' });
    const t2 = makeFakeXterm(doc, 2, { cssColor: '#ebdbb2' });
    const t3 = makeFakeXterm(doc, 3, { cssColor: '#ffffff' });

    openTerminalWithHoistedStyles(t1.term, doc.getElementById('a'));
    openTerminalWithHoistedStyles(t2.term, doc.getElementById('b'));
    openTerminalWithHoistedStyles(t3.term, doc.getElementById('c'));

    expect(doc.querySelectorAll('#a style, #b style, #c style').length).toBe(0);
    const scrollbarStyles = doc.head.querySelectorAll('style[data-anymux-xterm-style="scrollbar"]');
    expect(scrollbarStyles.length).toBe(1);
    expect(scrollbarStyles[0].textContent).toContain('#ffffff');

    const domSlots = [...doc.head.querySelectorAll('style[data-anymux-xterm-style="dom-slot"]')];
    // 1 shared dim slot + 1 slot for #ebdbb2 + 1 slot for #ffffff
    expect(domSlots.length).toBe(3);
    expect(t1.term.element.classList.contains('seam-xterm-s1')).toBe(true);
    expect(t2.term.element.classList.contains('seam-xterm-s1')).toBe(true);
    expect(t1.term.element.classList.contains('seam-xterm-s2')).toBe(true);
    expect(t2.term.element.classList.contains('seam-xterm-s2')).toBe(true);
    expect(t3.term.element.classList.contains('seam-xterm-s3')).toBe(true);
    expect(domSlots[1].textContent).toContain('.seam-xterm-s2 .xterm-rows { color: #ebdbb2; }');
    expect(domSlots[1].textContent).toContain('seam_xterm_blink_block_2');

    // Removing DomRenderer styles (e.g. WebGL attach) drops the slot class on that terminal while keeping the cached <style> mounted.
    t1.injected.theme.remove();
    expect(t1.term.element.classList.contains('seam-xterm-s2')).toBe(false);
    expect(t2.term.element.classList.contains('seam-xterm-s2')).toBe(true);
    expect(doc.head.querySelectorAll('style[data-anymux-xterm-style="dom-slot"]').length).toBe(3);

    // Updating a terminal to an existing theme swaps its slot class without allocating a new <style>.
    t3.injected.theme.textContent = '.xterm-dom-renderer-owner-3 .xterm-rows { color: #ebdbb2; } @keyframes blink_block_3 { 50% { color: #ebdbb2; } }';
    expect(t3.term.element.classList.contains('seam-xterm-s3')).toBe(false);
    expect(t3.term.element.classList.contains('seam-xterm-s2')).toBe(true);
    expect(doc.head.querySelectorAll('style[data-anymux-xterm-style="dom-slot"]').length).toBe(3);
  });

  it('hoists unknown styles cleanly and falls back to plain term.open when _core is absent', () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="a"></div><div id="b"></div></body></html>');
    const doc = dom.window.document;
    const t1 = makeFakeXterm(doc, 1);
    openTerminalWithHoistedStyles(t1.term, doc.getElementById('a'));
    const extra = doc.createElement('style');
    extra.textContent = '.custom-xterm-extra { opacity: 0.5; }';
    t1.injected.screen.appendChild(extra);
    expect(doc.querySelectorAll('#a style').length).toBe(0);
    expect(doc.head.querySelectorAll('style[data-anymux-xterm-style="fallback"]').length).toBe(1);
    extra.remove();
    expect(doc.head.querySelectorAll('style[data-anymux-xterm-style="fallback"]').length).toBe(0);

    const mockTerm = { open: vi.fn() };
    openTerminalWithHoistedStyles(mockTerm, doc.getElementById('b'));
    expect(mockTerm.open).toHaveBeenCalledTimes(1);
  });
});
