import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import {
  applyXtermSelectionRange,
  createMobileSelectionOverlay,
  orderedSelectionRange,
} from '../../plugins/workbench/client/mobile/selection-handles.js';
import {
  createMobileModeTracker,
  encodeMobileTouchScrollInput,
  encodeMobileTouchTapInput,
  readOsc8UriAtCell,
  scanMobileTerminalModes,
} from '../../plugins/workbench/client/mobile/mouse-and-osc8.js';
import {
  detectMobileInputZone,
  isTapInMobileInputZone,
} from '../../plugins/workbench/client/mobile/input-zone.js';
import {
  MOMENTUM_FRICTION_PER_16MS,
  RELEASE_VELOCITY_MAX_AGE_MS,
  computeActiveTerminalKeyboardLift,
  resolveHorizontalPaneSwipe,
  resolvePinchScaleBounds,
  resolvePinchTargetFontSize,
  smoothTouchVelocity,
  startMomentumScroll,
} from '../../plugins/workbench/client/mobile/gestures-and-keyboard.js';
import {
  AGENT_SMART_KEY_STEP_MS,
  applyStickyModifiersToInput,
  consumeOneShotModifiers,
  createStickyModifiersState,
  encodeTerminalKeyForModes,
  resolveAgentSmartKeys,
  sendSmartKeySequence,
  tapStickyModifier,
} from '../../plugins/workbench/client/mobile/sticky-and-smart-keys.js';

function createDomStub() {
  const dom = new JSDOM('<!doctype html><html><body><div class="seam-pane"><div class="pane-body"><div class="xterm"><div class="xterm-screen"></div></div></div></div></body></html>');
  const win = dom.window;
  const doc = win.document;
  const paneEl = doc.querySelector('.seam-pane');
  const bodyEl = doc.querySelector('.pane-body');
  const xtermEl = doc.querySelector('.xterm');
  const screenEl = doc.querySelector('.xterm-screen');

  paneEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 480 });
  screenEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 480 });

  const selections = [];
  let cleared = false;
  let selectionText = '  12 hello\u2502  world  \n  34 line2 ';
  const term = {
    cols: 80,
    rows: 24,
    element: xtermEl,
    buffer: { active: { viewportY: 0, type: 'normal' } },
    select: vi.fn((col, row, len) => { selections.push({ col, row, len }); }),
    clearSelection: vi.fn(() => { cleared = true; }),
    getSelection: vi.fn(() => selectionText),
    scrollLines: vi.fn((delta) => {
      term.buffer.active.viewportY = Math.max(0, Math.min(200, term.buffer.active.viewportY + delta));
    }),
  };

  return { win, doc, paneEl, bodyEl, screenEl, term, selections, wasCleared: () => cleared, setSelectionText: (v) => { selectionText = v; } };
}

describe('wave 2 mobile selection handles, auto-scroll, and gutter strip', () => {
  it('orders inverted anchor/focus pairs and computes xterm select length across rows', () => {
    const ordered = orderedSelectionRange({ anchor: { row: 5, col: 10 }, focus: { row: 3, col: 4 } });
    expect(ordered).toEqual({ start: { row: 3, col: 4 }, end: { row: 5, col: 10 } });
    const term = { cols: 80, select: vi.fn() };
    applyXtermSelectionRange(term, { anchor: { row: 5, col: 10 }, focus: { row: 3, col: 4 } });
    // (80 - 4) + 1*80 + (10 + 1) = 76 + 80 + 11 = 167
    expect(term.select).toHaveBeenCalledWith(4, 3, 167);
  });

  it('supports handle drag, crossing start past end, edge auto-scroll, and stripped copy', () => {
    vi.useFakeTimers();
    try {
      const stub = createDomStub();
      const copied = [];
      let cleared = 0;
      const overlay = createMobileSelectionOverlay({
        entry: { el: stub.paneEl, body: stub.bodyEl, term: stub.term },
        globalObj: stub.win,
        pointToCell: ({ clientX, clientY }) => ({
          col: Math.max(0, Math.min(79, Math.floor(clientX / 4))),
          row: stub.term.buffer.active.viewportY + Math.max(0, Math.min(23, Math.floor(clientY / 20))),
        }),
        onCopy: (text) => copied.push(text),
        onClear: () => { cleared += 1; },
      });

      overlay.show({ row: 4, col: 10 }, { row: 4, col: 20 });
      expect(overlay.isActive()).toBe(true);
      const startHandle = stub.paneEl.querySelector('.wb-sel-handle.is-start');
      const endHandle = stub.paneEl.querySelector('.wb-sel-handle.is-end');
      expect(startHandle).not.toBeNull();
      expect(endHandle).not.toBeNull();

      const touchEv = (type, clientX, clientY) => {
        const ev = new stub.win.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: [{ clientX, clientY }] });
        return ev;
      };

      // Drag start handle forward past end (row 6, col 5) and near bottom edge (y=470 > 440) -> triggers +1 auto-scroll
      stub.term.buffer.active.viewportY = 10;
      startHandle.dispatchEvent(touchEv('touchstart', 40, 80));
      expect(overlay.isDraggingHandle()).toBe(true);
      startHandle.dispatchEvent(touchEv('touchmove', 20, 470));
      vi.advanceTimersByTime(130);
      expect(stub.term.scrollLines).toHaveBeenCalledWith(1);
      startHandle.dispatchEvent(touchEv('touchend', 20, 470));
      expect(overlay.isDraggingHandle()).toBe(false);

      // Copy strips shared leading gutter whitespace before calling onCopy
      stub.setSelectionText('    alpha\n      beta');
      stub.paneEl.querySelector('.wb-touch-copy-inline').click();
      expect(copied).toEqual(['alpha\n  beta']);
      expect(overlay.isActive()).toBe(false);
      expect(cleared).toBe(1);

      overlay.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('wave 2 DECCKM, mouse wheel protocols, and OSC 8 lookup', () => {
  it('tracks DECCKM, SGR 1006, SGR-Pixels 1016, and X10/VT200 across chunks', () => {
    const modes = createMobileModeTracker();
    scanMobileTerminalModes(modes, '\x1b[?1h\x1b[?1002');
    scanMobileTerminalModes(modes, ';1016h');
    expect(modes.applicationCursorKeysMode).toBe(true);
    expect(modes.mouseTrackingMode).toBe('drag');
    expect(modes.sgrMousePixelsMode).toBe(true);
    expect(encodeMobileTouchScrollInput({
      term: { buffer: { active: { type: 'normal' } } },
      trackedModes: modes,
      lines: 2,
      cell: { col: 5, row: 7 },
      pixelX: 120.4,
      pixelY: 240.6,
    })).toBe('\x1b[<65;120;241M\x1b[<65;120;241M');

    // Switch to legacy X10/VT200 without SGR 1006 (SGR disabled, mouseEncodingKnown remains true)
    scanMobileTerminalModes(modes, '\x1b[?1000;1006l\x1b[?1000h');
    expect(modes.sgrMouseMode).toBe(false);
    expect(modes.sgrMousePixelsMode).toBe(false);
    expect(encodeMobileTouchScrollInput({
      term: { modes: { mouseTrackingMode: 'vt200' }, buffer: { active: { type: 'normal' } } },
      trackedModes: modes,
      lines: -1,
      cell: { col: 2, row: 3 },
    })).toBe(`\x1b[M${String.fromCharCode(64 + 32)}${String.fromCharCode(3 + 32)}${String.fromCharCode(4 + 32)}`);

    // Alt-screen without mouse tracking uses DECCKM SS3 vs CSI arrows
    scanMobileTerminalModes(modes, '\x1b[?1000l\x1b[?1h');
    expect(encodeMobileTouchScrollInput({
      term: { buffer: { active: { type: 'alternate' } } },
      trackedModes: modes,
      lines: -2,
    })).toBe('\x1bOA\x1bOA');
    scanMobileTerminalModes(modes, '\x1b[?1l');
    expect(encodeMobileTouchScrollInput({
      term: { buffer: { active: { type: 'alternate' } } },
      trackedModes: modes,
      lines: 1,
    })).toBe('\x1b[B');
  });

  it('reads OSC 8 URI from xterm cell link service safely', () => {
    const term = {
      buffer: { active: { getLine: (r) => (r === 3 ? { getCell: (c) => (c === 5 ? { extended: { urlId: 42 } } : {}) } : null) } },
      _core: { _oscLinkService: { getLinkData: (id) => (id === 42 ? { uri: 'https://example.com/docs' } : null) } },
    };
    expect(readOsc8UriAtCell(term, 5, 3)).toBe('https://example.com/docs');
    expect(readOsc8UriAtCell(term, 0, 3)).toBeNull();
  });
});

describe('wave 2 120Hz EMA momentum, pinch reflow, and keyboard avoidance lift', () => {
  it('smooths velocity and applies frame-rate-independent friction with 100ms rest cutoff', () => {
    let v = smoothTouchVelocity(0, 20, 10);
    v = smoothTouchVelocity(v, 10, 10);
    expect(v).toBeCloseTo(2 * 0.55 + 1 * 0.45, 4);

    // Cutoff after >100ms pause between last move and release
    const scrolled = [];
    const cancelStale = startMomentumScroll({
      globalObj: { requestAnimationFrame: () => 1 },
      initialVelocity: 1.5,
      lastMoveTime: 1000,
      cellHeight: 18,
      onScrollLines: (l) => scrolled.push(l),
      nowEpoch: () => 1000 + RELEASE_VELOCITY_MAX_AGE_MS + 10,
    });
    cancelStale();
    expect(scrolled).toEqual([]);

    // 120Hz (8ms step) decays with (0.945 ** (8/16)) per frame
    const callbacks = [];
    let rafSeq = 0;
    const fakeGlobal = {
      requestAnimationFrame: (cb) => { callbacks.push(cb); return ++rafSeq; },
      cancelAnimationFrame: vi.fn(),
    };
    let perfNow = 100;
    const cancel = startMomentumScroll({
      globalObj: fakeGlobal,
      initialVelocity: 2.5,
      lastMoveTime: 5000,
      cellHeight: 18,
      onScrollLines: (l) => scrolled.push(l),
      now: () => perfNow,
      nowEpoch: () => 5020,
    });
    perfNow += 8;
    callbacks.shift()(perfNow);
    const firstBatch = scrolled.reduce((a, b) => a + b, 0);
    expect(firstBatch).toBeGreaterThanOrEqual(1);
    expect(MOMENTUM_FRICTION_PER_16MS).toBeCloseTo(0.945, 3);
    cancel();
    expect(fakeGlobal.cancelAnimationFrame).toHaveBeenCalled();
  });

  it('computes snapped pinch font size, pinch scale bounds, and soft-keyboard cursor/footer lift', () => {
    expect(resolvePinchTargetFontSize(14, 1.35)).toBe(19);
    expect(resolvePinchTargetFontSize(14, 4)).toBe(22);
    expect(resolvePinchTargetFontSize(12, 0.5)).toBe(11);

    const midBounds = resolvePinchScaleBounds(14, { reflow: true });
    expect(midBounds.min).toBeCloseTo(11 / 14, 4);
    expect(midBounds.max).toBeCloseTo(22 / 14, 4);
    expect(resolvePinchScaleBounds(11, { reflow: true })).toEqual({ min: 1, max: 2 });
    expect(resolvePinchScaleBounds(22, { reflow: true })).toEqual({ min: 0.5, max: 1 });
    expect(resolvePinchScaleBounds(14, { reflow: false })).toEqual({ min: 1, max: 3 });

    // Cursor well above keyboard dock -> 0 lift needed in normal mode
    expect(computeActiveTerminalKeyboardLift({
      keyboardLift: 280,
      rows: 24,
      cursorY: 4,
      rowPitch: 20,
      terminalFrameHeight: 700,
      altScreen: false,
    })).toBe(0);

    // Cursor near bottom hidden behind keyboard -> lifts proportionally up to keyboardLift
    expect(computeActiveTerminalKeyboardLift({
      keyboardLift: 280,
      rows: 24,
      cursorY: 22,
      rowPitch: 20,
      terminalFrameHeight: 480,
      altScreen: false,
    })).toBeGreaterThan(0);

    // Alt-screen TUI fills frame -> full keyboard lift
    expect(computeActiveTerminalKeyboardLift({
      keyboardLift: 280,
      rows: 24,
      cursorY: 5,
      rowPitch: 20,
      terminalFrameHeight: 480,
      altScreen: true,
    })).toBe(280);
  });
});

describe('wave 2 3-state sticky modifiers and Agent Smart Keys', () => {
  it('supports one-shot and double-tap locked modifiers with mode-aware encoding', () => {
    let state = createStickyModifiersState();
    state = tapStickyModifier(state, 'ctrl', false);
    expect(state.ctrl).toBe('once');
    state = tapStickyModifier(state, 'alt', true);
    expect(state.alt).toBe('locked');
    state = tapStickyModifier(state, 'shift', false);
    expect(state.shift).toBe('once');

    // Ctrl + Shift + Alt + 'a' -> \x1b + (\x41 & 0x1f = \x01)
    expect(applyStickyModifiersToInput('a', state, {})).toBe('\x1b\x01');
    // CSI cursor with modifiers -> \x1b[1;<mod>A (1 + shift:1 + alt:2 + ctrl:4 = 8)
    expect(applyStickyModifiersToInput('\x1b[A', state, {})).toBe('\x1b[1;8A');

    // Consume one-shot clears ctrl/shift but keeps locked alt
    state = consumeOneShotModifiers(state);
    expect(state).toEqual({ ctrl: 'off', alt: 'locked', shift: 'off' });

    expect(encodeTerminalKeyForModes('\x1b[A', { applicationCursorKeysMode: true, kittyKeyboardFlags: 0 })).toBe('\x1bOA');
    expect(encodeTerminalKeyForModes('\x1b[13;2u', { kittyKeyboardFlags: 0, modifyOtherKeys: 0 })).toBe('\x1b\r');
    expect(encodeTerminalKeyForModes('\x1b[13;2u', { kittyKeyboardFlags: 1, modifyOtherKeys: 0 })).toBe('\x1b[13;2u');
  });

  it('resolves smart keys per agent/state and spaces multi-write sequences by 120ms', () => {
    vi.useFakeTimers();
    try {
      const claudePerm = resolveAgentSmartKeys({ agentType: 'claude', status: 'permission' });
      expect(claudePerm.keys.map((k) => k.id)).toEqual(['yes', 'always', 'no']);
      expect(claudePerm.keys[0].primary).toBe(true);

      const codexWork = resolveAgentSmartKeys({ agentType: 'codex', status: 'working' });
      expect(codexWork.keys.map((k) => k.writes[0])).toEqual(['\x1b', '\t', '\x1b[1;2D']);

      expect(resolveAgentSmartKeys({ appKind: 'opencode', status: 'waiting_attention' }).agent).toBe('opencode');
      expect(resolveAgentSmartKeys({ agentType: 'agy', status: 'working' }).agent).toBe('antigravity');

      const sent = [];
      sendSmartKeySequence(['\x1b', '\x1b'], (seq) => sent.push(seq), globalThis);
      expect(sent).toEqual(['\x1b']);
      vi.advanceTimersByTime(AGENT_SMART_KEY_STEP_MS - 1);
      expect(sent).toEqual(['\x1b']);
      vi.advanceTimersByTime(1);
      expect(sent).toEqual(['\x1b', '\x1b']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mobile agent/shell input-zone detection and touch tap click encoding', () => {
  function makeTerm(lines, {
    cols = 48,
    rows = lines.length,
    baseY = 0,
    viewportY = baseY,
    cursorY = rows - 1,
    cursorHidden = false,
    type = 'normal',
    shadedRows = new Set(),
    inverseRows = new Set(),
  } = {}) {
    const padded = Array.from({ length: baseY }, (_, i) => `scrollback-${i}`).concat(lines);
    return {
      cols,
      rows,
      _core: { coreService: { isCursorHidden: cursorHidden } },
      buffer: {
        active: {
          type,
          baseY,
          viewportY,
          cursorY,
          getLine: (absRow) => {
            if (absRow < 0 || absRow >= padded.length) return null;
            const text = padded[absRow] || '';
            const relRow = absRow - baseY;
            const isShaded = shadedRows.has(relRow);
            const isInverse = inverseRows.has(relRow);
            return {
              translateToString: () => text,
              getCell: (c) => ({
                getChars: () => text[c] || ' ',
                isBgDefault: () => !isShaded,
                getBgColorMode: () => (isShaded ? 0x02000000 : 0),
                getBgColor: () => (isShaded ? 0x262626 : 0),
                isInverse: () => isInverse && c === 2,
              }),
            };
          },
        },
      },
    };
  }

  it('detects Antigravity (agy) dual-rule and bare prompt input boxes while rejecting output and approval menus', () => {
    const agyBox = Array.from({ length: 24 }, (_, i) => `Agent response line ${i}`);
    agyBox[20] = '─'.repeat(48);
    agyBox[21] = '> fix mobile keyboard';
    agyBox[22] = '─'.repeat(48);
    agyBox[23] = '? for shortcuts   auto · Orchestrator · Gemini 4 Neon';
    const termBox = makeTerm(agyBox, { cursorY: 23, cursorHidden: true });
    const zoneBox = detectMobileInputZone(termBox, { agentKind: 'antigravity' });
    expect(zoneBox).toEqual({ topAbsRow: 20, bottomAbsRow: 22, kind: 'box' });
    expect(isTapInMobileInputZone(termBox, { col: 10, row: 5 }, { agentKind: 'antigravity' })).toBe(false);
    expect(isTapInMobileInputZone(termBox, { col: 10, row: 21 }, { agentKind: 'antigravity' })).toBe(true);

    const agyBare = Array.from({ length: 24 }, (_, i) => `Output ${i}`);
    agyBare[21] = '>';
    agyBare[22] = '● [14:01:50] 5m timer running';
    agyBare[23] = '? for shortcuts   auto · Orchestrator · Gemini 4 Neon';
    const termBare = makeTerm(agyBare, { cursorY: 23, cursorHidden: true });
    expect(isTapInMobileInputZone(termBare, { col: 4, row: 8 }, { agentKind: 'antigravity' })).toBe(false);
    expect(isTapInMobileInputZone(termBare, { col: 4, row: 21 }, { agentKind: 'antigravity' })).toBe(true);

    const agyApproval = Array.from({ length: 20 }, (_, i) => `Log ${i}`);
    agyApproval[16] = 'Run shell command?';
    agyApproval[17] = '❯ 1. Allow once';
    agyApproval[18] = '  2. Deny';
    agyApproval[19] = 'esc to cancel   auto · Orchestrator · Gemini 4 Neon';
    const termApproval = makeTerm(agyApproval, { cursorY: 17, cursorHidden: false });
    expect(detectMobileInputZone(termApproval, { agentKind: 'antigravity' })).toBeNull();
  });

  it('targets the actual agy prompt box when background-task, subagent, or queued-message trays sit below it', () => {
    // 1. Single-line background command tray below composer (3 horizontal rules)
    const bgTray = Array.from({ length: 31 }, (_, i) => `Output ${i}`);
    bgTray[24] = '─'.repeat(44);
    bgTray[25] = '>';
    bgTray[26] = '─'.repeat(44);
    bgTray[27] = '  ● [17:31:45] set -e SCRATCH="/U... running';
    bgTray[28] = '─'.repeat(44);
    bgTray[29] = '● READY [AUTO] ╱ Orchestrator (Neon) ╱ repo';
    bgTray[30] = 'ctx ██······ 28.8% · 5h 98% · wk 73% · sub 3';
    for (const cursorHidden of [false, true]) {
      const termBg = makeTerm(bgTray, { cursorY: 25, cursorHidden });
      expect(detectMobileInputZone(termBg, { agentKind: 'antigravity' })).toEqual({
        topAbsRow: 24,
        bottomAbsRow: 26,
        kind: 'box',
      });
      expect(isTapInMobileInputZone(termBg, { col: 4, row: 25 }, { agentKind: 'antigravity' })).toBe(true);
      expect(isTapInMobileInputZone(termBg, { col: 4, row: 27 }, { agentKind: 'antigravity' })).toBe(false);
    }

    // 2. Tall subagent tray (bottom rule of composer is lastContentRow - 7) + history prompt above
    const subTray = Array.from({ length: 34 }, (_, i) => `Output ${i}`);
    subTray[18] = '─'.repeat(57);
    subTray[19] = '> older user message';
    subTray[24] = '─'.repeat(57);
    subTray[25] = '> 都按推荐开始';
    subTray[26] = '─'.repeat(57);
    subTray[27] = '  ● Agent(self: Implementer 1) Running · 4m23s';
    subTray[28] = '  ● Agent(self: Implementer 2) Running · 4m24s';
    subTray[29] = '  ● Agent(self: Implementer 3) Running · 4m25s';
    subTray[30] = '  ↓ 3 more';
    subTray[31] = '─'.repeat(57);
    subTray[32] = '● READY [AUTO] ╱ Gemini 4 Neon (XHigh) ╱ windows';
    subTray[33] = 'ctx ██······ 27.7% · 5h 90% · wk 89% · sub 3/6';
    for (const cursorHidden of [false, true]) {
      const termSub = makeTerm(subTray, { cursorY: 25, cursorHidden });
      expect(detectMobileInputZone(termSub, { agentKind: 'antigravity' })).toEqual({
        topAbsRow: 24,
        bottomAbsRow: 26,
        kind: 'box',
      });
      expect(isTapInMobileInputZone(termSub, { col: 8, row: 25 }, { agentKind: 'antigravity' })).toBe(true);
      expect(isTapInMobileInputZone(termSub, { col: 8, row: 28 }, { agentKind: 'antigravity' })).toBe(false);
      expect(isTapInMobileInputZone(termSub, { col: 8, row: 19 }, { agentKind: 'antigravity' })).toBe(false);
    }

    // 3. Non-bullet queued-message tray below composer still loses to the actual prompt box
    const queuedTray = Array.from({ length: 31 }, (_, i) => `Output ${i}`);
    queuedTray[23] = '─'.repeat(52);
    queuedTray[24] = '> next prompt';
    queuedTray[25] = '─'.repeat(52);
    queuedTray[26] = '  Queued: run integration suite';
    queuedTray[27] = '  Press up to edit queued messages';
    queuedTray[28] = '─'.repeat(52);
    queuedTray[29] = '● READY [AUTO] ╱ Orchestrator (Neon) ╱ repo';
    queuedTray[30] = 'ctx ████···· 52.3%';
    const termQueued = makeTerm(queuedTray, { cursorY: 24, cursorHidden: true });
    expect(detectMobileInputZone(termQueued, { agentKind: 'antigravity' })).toEqual({
      topAbsRow: 23,
      bottomAbsRow: 25,
      kind: 'box',
    });
  });

  it('detects Codex shaded and bare prompt boxes, Claude dual-rule boxes, and dsh prompts', () => {
    const codexShaded = Array.from({ length: 24 }, (_, i) => `Codex output ${i}`);
    codexShaded[21] = '› Ask Codex to do anything';
    codexShaded[22] = '  multiline input';
    codexShaded[23] = 'GPT-5-codex · 100% context left';
    const termCodex = makeTerm(codexShaded, {
      cursorY: 21,
      cursorHidden: true,
      shadedRows: new Set([21, 22]),
    });
    expect(detectMobileInputZone(termCodex, { agentKind: 'codex' })).toMatchObject({ kind: 'shaded-box' });
    expect(isTapInMobileInputZone(termCodex, { col: 10, row: 4 }, { agentKind: 'codex' })).toBe(false);
    expect(isTapInMobileInputZone(termCodex, { col: 10, row: 21 }, { agentKind: 'codex' })).toBe(true);

    const claudeLines = Array.from({ length: 24 }, (_, i) => `Claude output ${i}`);
    claudeLines[20] = '─'.repeat(48);
    claudeLines[21] = '❯ ';
    claudeLines[22] = '─'.repeat(48);
    claudeLines[23] = '? for shortcuts   context: 18%';
    const termClaude = makeTerm(claudeLines, { cursorY: 21, cursorHidden: true });
    expect(detectMobileInputZone(termClaude, { agentKind: 'claude' })).toEqual({ topAbsRow: 20, bottomAbsRow: 22, kind: 'box' });
    expect(isTapInMobileInputZone(termClaude, { col: 3, row: 10 }, { agentKind: 'claude' })).toBe(false);
    expect(isTapInMobileInputZone(termClaude, { col: 3, row: 21 }, { agentKind: 'claude' })).toBe(true);

    const dshLines = Array.from({ length: 20 }, (_, i) => `dsh log ${i}`);
    dshLines[18] = '⌸ ❯ 自动';
    dshLines[19] = 'glm-5.3 · ● 1 · max';
    const termDsh = makeTerm(dshLines, { cursorY: 18, cursorHidden: true });
    expect(isTapInMobileInputZone(termDsh, { col: 2, row: 3 }, { agentKind: 'dsh' })).toBe(false);
    expect(isTapInMobileInputZone(termDsh, { col: 2, row: 18 }, { agentKind: 'dsh' })).toBe(true);
  });

  it('matches active shell cursor row at bottom, rejects scrolled-up scrollback, and ignores hidden-cursor viewers', () => {
    const shellLines = Array.from({ length: 20 }, (_, i) => (i === 19 ? 'user@host ~/repo $ ' : `stdout line ${i}`));
    const scrolledUp = makeTerm(shellLines, { baseY: 50, viewportY: 20, cursorY: 19, cursorHidden: false });
    expect(isTapInMobileInputZone(scrolledUp, { col: 5, row: 25 })).toBe(false);
    expect(isTapInMobileInputZone(scrolledUp, { col: 5, row: 69 })).toBe(true);

    const viewer = makeTerm(Array.from({ length: 20 }, (_, i) => `CPU ${i}%`), {
      type: 'alternate',
      cursorY: 0,
      cursorHidden: true,
    });
    expect(detectMobileInputZone(viewer)).toBeNull();
  });

  it('encodes single-tap clicks only when terminal mouse tracking is active', () => {
    const state = createMobileModeTracker();
    expect(encodeMobileTouchTapInput({ term: {}, trackedModes: state, cell: { col: 4, row: 2 } })).toBeNull();
    scanMobileTerminalModes(state, '\x1b[?1000;1006h');
    expect(encodeMobileTouchTapInput({ term: {}, trackedModes: state, cell: { col: 4, row: 2 } })).toBe('\x1b[<0;5;3M\x1b[<0;5;3m');
    scanMobileTerminalModes(state, '\x1b[?1016h');
    expect(encodeMobileTouchTapInput({ term: {}, trackedModes: state, cell: { col: 4, row: 2 }, pixelX: 35, pixelY: 52 })).toBe('\x1b[<0;35;52M\x1b[<0;35;52m');
  });

  it('resolves horizontal pane swipe distance, fast flick, zero-elapsed jitter, and diagonal rejection', () => {
    expect(resolveHorizontalPaneSwipe(-80, 6, 300)).toBe(1);
    expect(resolveHorizontalPaneSwipe(80, -4, 300)).toBe(-1);
    expect(resolveHorizontalPaneSwipe(-40, 4, 70)).toBe(1);
    expect(resolveHorizontalPaneSwipe(40, 4, 70)).toBe(-1);
    expect(resolveHorizontalPaneSwipe(-45, 4, 300)).toBe(0);
    expect(resolveHorizontalPaneSwipe(45, 4, 0)).toBe(0);
    expect(resolveHorizontalPaneSwipe(-70, 68, 120)).toBe(0);
    expect(resolveHorizontalPaneSwipe(-30, 0, 40)).toBe(0);
  });
});
