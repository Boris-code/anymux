import { validateTarget, validateWindowTarget, newId } from './model.js';
import { TileRegistry, parseTilePayload } from './tile-registry.js';
import {
  cancelWorkplaneDrag,
  captureFlipRects,
  captureOutgoingStageGhost,
  computeNativeStageTransition,
  computeWorkplaneCenterPos,
  createRatioBubble,
  flushActiveFlipAnimations,
  flushStageGhosts,
  focusRibbonPane,
  focusWorkplanePane,
  playFlip,
  refreshDeckBackCards,
  refreshWingContainer,
  renderCockpitView,
  renderDeckView,
  renderRibbonView,
  renderWorkplaneView,
  resolvePaneStatus,
} from './stage-view.js';
import {
  collectStagePaneIds,
  containsStagePane,
  countStagePanes,
  createStageGroup,
  deserializeStageGroup,
  deserializeStageGroups,
  dissolveStageGroupById,
  equalizeStageGroupBranch,
  findStageGroupByPane,
  insertPaneIntoStageGroup,
  normalizeRatios,
  pruneStageGroup,
  pruneStageGroups,
  removePaneFromStageGroup,
  removePaneFromStageGroups,
  replacePaneInStageGroup,
  resizeStageGroupDivider,
  serializeStageGroup,
  serializeStageGroups,
  stageGroupTopologyKey,
  upsertStageGroup,
} from './stage-group.js';
import { buildPaneCardModel, buildPaneGroupCardModel, createStableOrderController } from './stage-card-model.js';
import {
  DEFAULT_PASTE_CHUNK_MAX_BYTES,
  iterateUtf8InputChunks,
  markTerminalBracketedPasteInterrupted,
  observeTerminalBracketedPasteModeOutput,
  pasteTerminalText,
} from './terminal/paste.js';
import { activateAnymuxUnicodeProvider } from './terminal/unicode-provider.js';
import {
  TerminalKittyKeyboardModeTracker,
  createImeDeferredNewlineTracker,
  createTerminalKeyHandler,
} from './terminal/keyboard.js';
import { createPaneSearchController } from './terminal/search.js';
import { createWindowSocket } from './terminal/local-stream.js';
import { installLineEditor } from './terminal/line-editor.js';
import {
  createNativeTerminalSocket,
  isNativeTerminalTransient,
  nativeTerminalAvailable,
  nativeTerminalTransitionsAvailable,
  readNativeTerminalGeometry,
} from './terminal/native-bridge.js';
import {
  applyDomBlockFills,
  createWebglRecoveryPolicy,
  flushPendingEcho,
  forceRepaintThroughRenderPause,
  openTerminalWithHoistedStyles,
  readStableCellSize,
  repairPaneWebglCanvasDpr,
  resolveMinimumContrastRatio,
  restoreReleasedPaneWebglCanvas,
  stripTerminalSelectionGutter,
} from './terminal/rendering.js';
import {
  captureTerminalScrollAnchor,
  installClearScrollbackScrollFix,
  isOutputOnlyScrollDelta,
  resolveRestoredViewportY,
  restoreTerminalScroll,
  syncXtermViewportScroll,
} from './terminal/scroll-preservation.js';
import {
  getHiddenWebglRetentionRegistry,
  stopReleasingWebglCanvasBacking,
} from './terminal/webgl-retention.js';
import {
  containerClientSizeChanged,
  createStableGridScheduler,
  readContainerClientSize,
} from './terminal/reveal-fit.js';
import {
  createLinkPtyMouseSuppressor,
  createOsc52Coalescer,
  isTerminalFocusReport,
  mode2031SequenceFor,
  scanAndReplyOscColorQueries,
  scanMode2031ReplyDecision,
} from './terminal/protocol-replies.js';
import { createMobileSelectionOverlay } from './mobile/selection-handles.js';
import {
  createMobileModeTracker,
  encodeMobileTouchScrollInput,
  encodeMobileTouchTapInput,
  readOsc8UriAtCell,
  scanMobileTerminalModes,
} from './mobile/mouse-and-osc8.js';
import { detectMobileInputZone } from './mobile/input-zone.js';
import {
  computeActiveTerminalKeyboardLift,
  MOBILE_PINCH_COMMIT_THRESHOLD,
  resolveHorizontalPaneSwipe,
  resolvePinchScaleBounds,
  resolvePinchTargetFontSize,
  smoothTouchVelocity,
  startMomentumScroll,
} from './mobile/gestures-and-keyboard.js';
import {
  applyStickyModifiersToInput,
  consumeOneShotModifiers,
  createStickyModifiersState,
  encodeTerminalKeyForModes,
  hasActiveStickyModifier,
} from './mobile/sticky-and-smart-keys.js';

const FONT_FAMILY = "'Anymux Mono', 'Maple Mono NF CN', 'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Symbols Nerd Font Mono', ui-monospace, 'SFMono-Regular', 'Menlo', monospace";
const MAX_WEBGL_PANES = 2;
const DEFAULT_PANE_SCROLLBACK = 2000;
const EXPANDED_PANE_SCROLLBACK = 10_000;
const MIN_TILE_PANE_COLS = 30;
const MIN_TILE_PANE_ROWS = 8;
const MAX_RENDER_BACKLOG = 16 * 1024 * 1024;
const INPUT_CHUNK_BYTES = 32768;
const CHROMELESS_ENABLED = false;
const NATIVE_GEOMETRY_ATTR_FILTER = ['aria-modal', 'class', 'hidden', 'inert', 'open', 'style'];
const NATIVE_GEOMETRY_IGNORED_BODY_CHILDREN = '.ms-app, #ms-toast, .ms-toast, script, style, link, template';
const NATIVE_GEOMETRY_ANCESTOR_OVERLAY_SELECTOR = '.blk-mode-float, .blk-mode-max, .fp-overlay';
const RICH_TILE_SCROLL_SELECTOR = [
  '.seam-tile-body',
  '.fp-body',
  '.fp-embedded-body',
  '.fp-md-wrap',
  '.fp-code-wrap',
  '.fp-html-source',
  '.fp-svg-source',
  '.fp-xlsx-panes',
  '.fp-md-outline-list',
  '.git-state',
  '.git-list',
  '.git-diff-scroll',
  '.git-log',
  '.git-log-detail',
  '.git-branches-body',
  '.git-conflict-view',
  '.git-preview',
  '.git-stash-list',
  '.blk-body',
  '.blk-grid-wrap',
  '.blk-db-side',
  '.blk-db-structure',
  '.blk-lanes',
  '.blk-cards',
  '.browser-stage.is-framed',
  '.browser-start',
  '[style*="overflow"]',
].join(', ');
const SYNC_UPDATE_START = new Uint8Array([0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36, 0x68]);
const SYNC_UPDATE_END = new Uint8Array([0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36, 0x6c]);
const SGR_HOVER_MOVE_RE = /^\x1b\[<(?:35|39|43|47|51|55|59|63);\d+;\d+[Mm]$/;

const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const TRACKPAD_WHEEL_DELTA_THRESHOLD = 100;
const DISCRETE_WHEEL_DELTA_UNIT = 120;
const CONTINUOUS_GESTURE_GAP_MS = 300;
const WHEEL_DELTA_RATIOS = [3, 1];
const WHEEL_DELTA_TOLERANCE = 3;
const DEFAULT_CELL_HEIGHT = 16;
const LOG_ACCEL = 1.6;
const FAST_STREAK_MIN_GAP_MS = 16;
const FAST_STREAK_MAX_GAP_MS = 45;
const FAST_STREAK_MAX_BONUS = 3;
const FAST_STREAK_STEPS = 4;
const FAST_STREAK_DECAY_RATIO = 0.85;
const MAX_BASE_ROWS = 6;
const MAX_DISCRETE_ROWS = 9;
const MAX_REPORTS_PER_FLUSH = 24;
const REPLAYED_WHEEL_FLAG = '__anymuxReplayedWheelEvent';

function readWheelDeltaY(event) {
  if (typeof event.wheelDeltaY === 'number' && Number.isFinite(event.wheelDeltaY)) return event.wheelDeltaY;
  if (typeof event.wheelDelta === 'number' && Number.isFinite(event.wheelDelta)) return event.wheelDelta;
  return null;
}

function isContinuousGesture(event, state) {
  if ((event.deltaMode ?? DOM_DELTA_PIXEL) !== DOM_DELTA_PIXEL) {
    state.continuousGestureAt = null;
    return false;
  }
  const ts = typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp) ? event.timeStamp : null;
  const rawWheel = readWheelDeltaY(event);
  const ratioMatch = rawWheel !== null && WHEEL_DELTA_RATIOS.some(
    (ratio) => Math.abs(Math.abs(event.deltaY) * ratio - Math.abs(rawWheel)) <= WHEEL_DELTA_TOLERANCE,
  );
  const continuous = rawWheel === null
    || Math.abs(rawWheel) < TRACKPAD_WHEEL_DELTA_THRESHOLD
    || (ts !== null && state.continuousGestureAt !== null && ts >= state.continuousGestureAt
      && ts - state.continuousGestureAt <= CONTINUOUS_GESTURE_GAP_MS && ratioMatch);
  state.continuousGestureAt = continuous ? ts : null;
  return continuous;
}

function readCellHeight(term) {
  const coreH = term?._core?._renderService?.dimensions?.css?.cell?.height;
  if (typeof coreH === 'number' && Number.isFinite(coreH) && coreH > 0) return coreH;
  const rect = term?.element?.querySelector?.('.xterm-screen')?.getBoundingClientRect?.();
  if (rect && rect.height > 0 && term.rows > 0) return rect.height / term.rows;
  return DEFAULT_CELL_HEIGHT;
}

/**
 * Smooths trackpad & discrete wheel events for mouse-tracking TUIs,
 * avoiding xterm's 0.3x trackpad attenuation and coalescing multi-row reports per microtask.
 */
export function installTuiWheelHandler(term, {
  onBeforeDrain,
  onAfterDrain,
  multiplier = 1,
  global: hostGlobal = null,
} = {}) {
  if (typeof term?.attachCustomWheelEventHandler !== 'function') return () => {};
  const win = hostGlobal || term.element?.ownerDocument?.defaultView || globalThis;
  const scheduleMicrotask = typeof win.queueMicrotask === 'function'
    ? (fn) => win.queueMicrotask(fn)
    : (fn) => Promise.resolve().then(fn);
  const mult = typeof multiplier === 'number' && Number.isFinite(multiplier)
    ? Math.round(Math.min(10, Math.max(1, multiplier)))
    : 1;
  const state = {
    continuousGestureAt: null,
    fastStreak: 0,
    lastDistanceRows: null,
    lastInputAt: null,
    pendingDirection: 0,
    pendingRows: 0,
    pendingReports: 0,
    pendingEvent: null,
    pendingTarget: null,
    drainScheduled: false,
  };
  let disposed = false;

  const drain = () => {
    state.drainScheduled = false;
    if (disposed || !state.pendingTarget || !state.pendingEvent || state.pendingReports <= 0) {
      state.pendingReports = 0;
      state.pendingEvent = null;
      state.pendingTarget = null;
      return;
    }
    if (!term.modes?.mouseTrackingMode || term.modes.mouseTrackingMode === 'none') {
      state.pendingReports = 0;
      state.pendingDirection = 0;
      state.pendingEvent = null;
      state.pendingTarget = null;
      return;
    }
    const target = state.pendingTarget;
    const src = state.pendingEvent;
    const count = Math.min(MAX_REPORTS_PER_FLUSH, state.pendingReports);
    state.pendingReports = 0;
    state.pendingEvent = null;
    state.pendingTarget = null;
    const WheelEventCtor = win.WheelEvent || globalThis.WheelEvent;
    if (typeof WheelEventCtor !== 'function') return;
    const dirY = src.deltaY < 0 ? -1 : 1;
    onBeforeDrain?.();
    try {
      for (let i = 0; i < count; i++) {
        const replay = new WheelEventCtor(src.type || 'wheel', {
          bubbles: src.bubbles !== false,
          cancelable: src.cancelable !== false,
          composed: src.composed !== false,
          view: src.view,
          detail: src.detail,
          screenX: src.screenX,
          screenY: src.screenY,
          clientX: src.clientX,
          clientY: src.clientY,
          ctrlKey: src.ctrlKey,
          altKey: src.altKey,
          shiftKey: src.shiftKey,
          metaKey: src.metaKey,
          button: src.button,
          buttons: src.buttons,
          relatedTarget: src.relatedTarget,
          deltaX: 0,
          deltaY: dirY,
          deltaZ: 0,
          deltaMode: DOM_DELTA_LINE,
        });
        Object.defineProperty(replay, REPLAYED_WHEEL_FLAG, { configurable: true, value: true });
        target.dispatchEvent(replay);
      }
    } finally {
      onAfterDrain?.();
    }
  };

  term.attachCustomWheelEventHandler((event) => {
    if (disposed || !event || event[REPLAYED_WHEEL_FLAG] === true) return true;
    const modeName = term.modes?.mouseTrackingMode;
    if (!modeName || modeName === 'none' || event.deltaY === 0 || event.shiftKey || event.ctrlKey || event.metaKey) {
      return true;
    }

    const dir = event.deltaY < 0 ? -1 : 1;
    if (state.pendingDirection !== 0 && state.pendingDirection !== dir) {
      state.fastStreak = 0;
      state.lastDistanceRows = null;
      state.lastInputAt = null;
      state.pendingRows = 0;
      state.pendingReports = 0;
    }
    state.pendingDirection = dir;

    const continuous = isContinuousGesture(event, state);
    const cellHeight = readCellHeight(term);
    const deltaMode = event.deltaMode ?? DOM_DELTA_PIXEL;
    const absY = Math.abs(event.deltaY);
    const rawRows = deltaMode === DOM_DELTA_LINE
      ? absY
      : deltaMode === DOM_DELTA_PAGE
        ? absY * Math.max(1, term.rows || 24)
        : absY / cellHeight;

    let wholeRows;
    if (continuous) {
      state.fastStreak = 0;
      state.lastDistanceRows = null;
      state.lastInputAt = null;
      const acc = state.pendingRows + rawRows;
      wholeRows = Math.trunc(acc);
      state.pendingRows = acc - wholeRows;
    } else {
      const rawWheel = readWheelDeltaY(event);
      const wheelRows = rawWheel === null ? 0 : Math.abs(rawWheel) / DISCRETE_WHEEL_DELTA_UNIT;
      const dist = Math.max(1, rawRows, wheelRows);
      const base = dist <= 1 ? dist : Math.min(MAX_BASE_ROWS, 1 + Math.log2(dist) * LOG_ACCEL);
      let bonus = 0;
      const ts = typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp) ? event.timeStamp : null;
      if (ts !== null) {
        const gap = state.lastInputAt === null ? null : ts - state.lastInputAt;
        const decayed = state.lastDistanceRows !== null && dist < state.lastDistanceRows * FAST_STREAK_DECAY_RATIO;
        state.lastDistanceRows = dist;
        state.lastInputAt = ts;
        if (decayed || gap === null || gap < 0 || gap > FAST_STREAK_MAX_GAP_MS) {
          state.fastStreak = 0;
        } else {
          const factor = gap <= FAST_STREAK_MIN_GAP_MS
            ? 1
            : (FAST_STREAK_MAX_GAP_MS - gap) / (FAST_STREAK_MAX_GAP_MS - FAST_STREAK_MIN_GAP_MS);
          state.fastStreak = Math.min(FAST_STREAK_STEPS, state.fastStreak + 1);
          bonus = FAST_STREAK_MAX_BONUS * factor * (state.fastStreak / FAST_STREAK_STEPS);
        }
      } else {
        state.fastStreak = 0;
        state.lastDistanceRows = null;
        state.lastInputAt = null;
      }
      const scaled = Math.min(MAX_DISCRETE_ROWS, base + bonus) * mult;
      const acc = state.pendingRows + scaled;
      wholeRows = Math.trunc(acc);
      state.pendingRows = acc - wholeRows;
    }

    event.preventDefault?.();
    if (wholeRows > 0) {
      const EventTargetCtor = win.EventTarget;
      const target = (typeof EventTargetCtor === 'function' && event.currentTarget instanceof EventTargetCtor)
        ? event.currentTarget
        : (event.currentTarget || term.element);
      if (!target || typeof target.dispatchEvent !== 'function') return false;
      state.pendingReports += wholeRows;
      state.pendingEvent = event;
      state.pendingTarget = target;
      if (!state.drainScheduled) {
        state.drainScheduled = true;
        scheduleMicrotask(drain);
      }
    }
    return false;
  });

  return () => {
    if (disposed) return;
    disposed = true;
    state.pendingReports = 0;
    state.pendingRows = 0;
    state.pendingDirection = 0;
    state.pendingEvent = null;
    state.pendingTarget = null;
    state.drainScheduled = false;
    term.attachCustomWheelEventHandler(() => true);
  };
}

const SVG_NS = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true">';
const PANE_ICONS = {
  claude: SVG_NS + '<path d="M12 3v4M12 17v4M4.9 6.5l3.2 2M15.9 15.5l3.2 2M4.9 17.5l3.2-2M15.9 8.5l3.2-2"/></svg>',
  codex: SVG_NS + '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 9.5 2.5 2.5-2.5 2.5M12.5 14.5H16"/></svg>',
  git: SVG_NS + '<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 8.2v7.6M18 10.2c0 3.6-4.8 3.2-9.8 5.6"/></svg>',
  browser: SVG_NS + '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  diff: SVG_NS + '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5M9.5 14h5M12 11.5v5"/></svg>',
  doc: SVG_NS + '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5M8 13h8M8 17h5"/></svg>',
  rich: SVG_NS + '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="18" height="8" rx="1.5"/></svg>',
  shell: SVG_NS + '<path d="m7 8 4 4-4 4M13 16h5"/></svg>',
  splitH: SVG_NS + '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg>',
  splitV: SVG_NS + '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/></svg>',
  zoom: SVG_NS + '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/></svg>',
  unzoom: SVG_NS + '<path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5"/></svg>',
  unstage: SVG_NS + '<path d="M11 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6M13 14l8 7m-6 0h6v-6"/></svg>',
  more: SVG_NS + '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>',
  close: SVG_NS + '<path d="M18 6 6 18M6 6l12 12"/></svg>',
  device: SVG_NS + '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M11 18h2"/></svg>',
  minimize: SVG_NS + '<path d="M6 12h12"/></svg>',
};

// xterm's public onData omits the input source (`wasUserInput`). Track that
// bit so callers can distinguish real user input from xterm.js parser replies;
// in control-mode `/ws/window-stream`, tmux already answers pane queries locally
// and must not receive duplicate xterm parser replies via `send-keys`.
export function installInputHandler(term, send) {
  const core = term._core?.coreService;
  if (typeof core?.triggerDataEvent !== 'function') throw new Error('终端组件版本不兼容，请更新面板。');
  const original = core.triggerDataEvent;
  let user = false;
  const forwarded = function (data, wasUserInput = false) {
    const previous = user; user = wasUserInput;
    try { return original.call(this, data, wasUserInput); } finally { user = previous; }
  };
  core.triggerDataEvent = forwarded;
  const listener = term.onData((data) => send(data, user));
  return () => { listener.dispose(); if (core.triggerDataEvent === forwarded) core.triggerDataEvent = original; };
}

export function installClipboardHandler(term, copy) {
  return term.parser.registerOscHandler(52, (payload) => {
    const separator = payload.indexOf(';');
    const encoded = payload.slice(separator + 1);
    // Clipboard queries are never answered by the browser. Keep side effects out
    // of snapshots/history and bound the live copy, like the legacy OSC52 path.
    if (separator < 0 || encoded === '?' || encoded.length > 1_500_000) return true;
    try {
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      copy(new TextDecoder().decode(bytes));
    } catch { /* malformed clipboard content is not terminal input */ }
    return true;
  });
}

// tmux consumes ESC k ... ST as a window name, but xterm prints the payload.
// Close the opening ESC with '\' and pad the name with NULs to preserve ACK
// byte counts. Like tmux's rename_string state, resume at ESC, CAN or SUB.
function maskWindowTitles(entry, bytes) {
  let result = bytes;
  for (let i = 0; i < bytes.length; i++) {
    if (!entry.inWindowTitle) {
      i = bytes.indexOf(0x6b, i); // k
      if (i === -1) break;
      if (i === 0 ? !entry.liveTrailingEsc : bytes[i - 1] !== 0x1b) continue;
      if (result === bytes) result = new Uint8Array(bytes);
      result[i] = 0x5c;
      entry.inWindowTitle = true;
    } else if (bytes[i] === 0x1b || bytes[i] === 0x18 || bytes[i] === 0x1a) {
      entry.inWindowTitle = false;
    } else {
      if (result === bytes) result = new Uint8Array(bytes);
      result[i] = 0;
    }
  }
  entry.liveTrailingEsc = bytes[bytes.length - 1] === 0x1b;
  return result;
}

export function decodeWindowBinaryFrame(raw) {
  let bytes;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else throw new Error('无效的二进制窗口帧');

  if (bytes.byteLength < 9) throw new Error('窗口帧长度无效');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frameType = view.getUint8(0);
  const paneNum = view.getUint32(1, false);
  const seq = view.getUint32(5, false);
  const paneId = '%' + paneNum;

  if (frameType === 0x01) {
    return { kind: 'output', paneId, seq, data: bytes.subarray(9) };
  }
  if (frameType === 0x02) {
    if (bytes.byteLength < 21) throw new Error('快照帧长度无效');
    return {
      kind: 'snapshot',
      paneId,
      seq,
      cols: view.getUint16(9, false),
      rows: view.getUint16(11, false),
      historyLines: view.getUint32(13, false),
      historyTotal: view.getUint32(17, false),
      data: bytes.subarray(21),
    };
  }
  if (frameType === 0x03) {
    if (bytes.byteLength < 25) throw new Error('分片快照帧长度无效');
    const chunkIndex = view.getUint16(21, false);
    const chunkCount = view.getUint16(23, false);
    if (chunkCount < 1 || chunkIndex >= chunkCount) throw new Error('快照分片索引无效');
    return {
      kind: 'snapshot-chunk',
      paneId,
      seq,
      cols: view.getUint16(9, false),
      rows: view.getUint16(11, false),
      historyLines: view.getUint32(13, false),
      historyTotal: view.getUint32(17, false),
      chunkIndex,
      chunkCount,
      data: bytes.subarray(25),
    };
  }
  throw new Error('未知二进制帧类型: ' + frameType);
}

function basenameOf(path) {
  if (!path) return '';
  const clean = String(path).replace(/[\\/]+$/, '');
  if (!clean) return '/';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.pop() || clean;
}

function commandKind(command) {
  const lower = String(command || '').toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('git') || lower.includes('lazygit')) return 'git';
  return 'shell';
}

const PANE_RAIL_PX = 30;
const MOBILE_PANE_RAIL_PX = 0;
const PANE_PAD_X = 16;
const PANE_PAD_Y = 10;
const PANE_MIN_PAD_X = 8; // left padding before canvas; right 8px is compressible breathing room
const PANE_MIN_PAD_Y = 4; // top padding before canvas; bottom 6px is compressible breathing room
const DIVIDER_PX = 1;

function measureLayoutMetrics(node, panes, cell, railPx = PANE_RAIL_PX, extra = null) {
  const dividerPx = extra?.dividerPx ?? DIVIDER_PX;
  const paneBorderX = extra?.paneBorderX ?? 0;
  const paneBorderY = extra?.paneBorderY ?? 0;
  const fallback = {
    chromeW: PANE_PAD_X + paneBorderX,
    chromeH: railPx + PANE_PAD_Y + paneBorderY,
    contentCols: 1,
    contentRows: 1,
    netWidthPx: PANE_PAD_X + paneBorderX,
    netHeightPx: railPx + PANE_PAD_Y + paneBorderY,
    minNetWidthPx: PANE_MIN_PAD_X + paneBorderX,
    minNetHeightPx: railPx + PANE_MIN_PAD_Y + paneBorderY,
  };
  if (!node) return fallback;
  if (node.type === 'pane') {
    const entry = panes?.get(node.paneId);
    const isRich = Boolean(entry?.isRich);
    const chromeW = (isRich ? 0 : PANE_PAD_X) + paneBorderX;
    const chromeH = railPx + (isRich ? 0 : PANE_PAD_Y) + paneBorderY;
    const minChromeW = (isRich ? 0 : PANE_MIN_PAD_X) + paneBorderX;
    const minChromeH = railPx + (isRich ? 0 : PANE_MIN_PAD_Y) + paneBorderY;
    const layoutW = node.width || entry?.meta?.width || 1;
    const layoutH = node.height || entry?.meta?.height || 1;
    const contentCols = Math.max(1, entry?.meta?.width || layoutW);
    const contentRows = Math.max(1, entry?.meta?.height || layoutH);
    // Clamp per-pane tmux non-content cells (e.g. pane-border-status) to [0, 2]
    // so transient/stale metadata cannot distort window resize calculations.
    const borderCols = Math.max(0, Math.min(2, layoutW - contentCols));
    const borderRows = Math.max(0, Math.min(2, layoutH - contentRows));
    return {
      chromeW,
      chromeH,
      contentCols,
      contentRows,
      netWidthPx: chromeW - borderCols * cell.width,
      netHeightPx: chromeH - borderRows * cell.height,
      minNetWidthPx: minChromeW - borderCols * cell.width,
      minNetHeightPx: minChromeH - borderRows * cell.height,
    };
  }
  const children = (node.children || []).filter((child) => child && (child.type !== 'pane' || !panes || panes.has(child.paneId)));
  if (!children.length) return fallback;
  const childMetrics = children.map((child) => measureLayoutMetrics(child, panes, cell, railPx, extra));
  const dividerCount = Math.max(0, children.length - 1);
  if (node.dir === 'row') {
    return {
      chromeW: childMetrics.reduce((sum, item) => sum + item.chromeW, 0) + dividerCount * dividerPx,
      chromeH: Math.max(...childMetrics.map((item) => item.chromeH)),
      contentCols: Math.max(1, childMetrics.reduce((sum, item) => sum + item.contentCols, 0)),
      contentRows: Math.max(1, Math.min(...childMetrics.map((item) => item.contentRows))),
      netWidthPx: childMetrics.reduce((sum, item) => sum + item.netWidthPx, 0) + dividerCount * (dividerPx - cell.width),
      netHeightPx: Math.max(...childMetrics.map((item) => item.netHeightPx)),
      minNetWidthPx: childMetrics.reduce((sum, item) => sum + item.minNetWidthPx, 0) + dividerCount * (dividerPx - cell.width),
      minNetHeightPx: Math.max(...childMetrics.map((item) => item.minNetHeightPx)),
    };
  }
  return {
    chromeH: childMetrics.reduce((sum, item) => sum + item.chromeH, 0) + dividerCount * dividerPx,
    chromeW: Math.max(...childMetrics.map((item) => item.chromeW)),
    contentRows: Math.max(1, childMetrics.reduce((sum, item) => sum + item.contentRows, 0)),
    contentCols: Math.max(1, Math.min(...childMetrics.map((item) => item.contentCols))),
    netHeightPx: childMetrics.reduce((sum, item) => sum + item.netHeightPx, 0) + dividerCount * (dividerPx - cell.height),
    netWidthPx: Math.max(...childMetrics.map((item) => item.netWidthPx)),
    minNetHeightPx: childMetrics.reduce((sum, item) => sum + item.minNetHeightPx, 0) + dividerCount * (dividerPx - cell.height),
    minNetWidthPx: Math.max(...childMetrics.map((item) => item.minNetWidthPx)),
  };
}

function measureActivePaneAxis(node, paneId, panes, axis) {
  if (!node) return { found: false, paneContent: 0, totalContent: 0, fixed: 0 };
  if (node.type === 'pane') {
    const layoutSize = axis === 'row' ? node.width : node.height;
    const meta = panes?.get(node.paneId)?.meta;
    const content = Math.max(1, (axis === 'row' ? meta?.width : meta?.height) || layoutSize || 1);
    const fixed = Math.max(0, Math.min(2, (layoutSize || content) - content));
    return {
      found: node.paneId === paneId,
      paneContent: node.paneId === paneId ? content : 0,
      totalContent: content,
      fixed,
    };
  }
  const children = (node.children || []).filter((child) => child && (child.type !== 'pane' || !panes || panes.has(child.paneId)));
  if (!children.length) return { found: false, paneContent: 0, totalContent: 0, fixed: 0 };
  const results = children.map((child) => measureActivePaneAxis(child, paneId, panes, axis));
  const foundChild = results.find((item) => item.found);
  if (node.dir !== axis) return foundChild || results[0];
  const totalContent = Math.max(1, results.reduce((sum, item) => sum + item.totalContent, 0));
  const fixed = results.reduce((sum, item) => sum + item.fixed, 0) + Math.max(0, children.length - 1);
  return {
    found: Boolean(foundChild),
    paneContent: foundChild ? foundChild.paneContent : 0,
    totalContent,
    fixed,
  };
}

function firstLeafPaneId(node, side = 'start') {
  if (!node) return null;
  if (node.type === 'pane') return node.paneId || node.id || null;
  const children = node.children || [];
  if (!children.length) return null;
  return firstLeafPaneId(side === 'end' ? children[children.length - 1] : children[0], side);
}

function findLayoutPaneNode(node, paneId) {
  if (!node || !paneId) return null;
  if (node.type === 'pane') return (node.paneId === paneId || node.id === paneId) ? node : null;
  for (const child of node.children || []) {
    const hit = findLayoutPaneNode(child, paneId);
    if (hit) return hit;
  }
  return null;
}

function layoutTreeTopologySignature(node) {
  if (!node) return '';
  if (node.type === 'pane') return 'pane(' + (node.paneId || '') + ')';
  if (node.type !== 'split' || !Array.isArray(node.children)) return '';
  return node.dir + '(' + node.children.map(layoutTreeTopologySignature).join(',') + ')';
}

function minLayoutSpan(node, dir, panes) {
  if (!node) return 2;
  if (node.type === 'pane') {
    const entry = panes?.get(node.paneId);
    const nodeDim = dir === 'row' ? node.width : node.height;
    const metaDim = dir === 'row' ? entry?.meta?.width : entry?.meta?.height;
    const minContent = Math.min(2, Math.max(1, metaDim || nodeDim || 2));
    const border = (Number.isInteger(nodeDim) && Number.isInteger(metaDim))
      ? Math.max(0, Math.min(2, nodeDim - metaDim))
      : 0;
    return minContent + border;
  }
  const children = (node.children || []).filter((child) => child && (child.type !== 'pane' || !panes || panes.has(child.paneId)));
  if (!children.length) return 2;
  const childMins = children.map((child) => minLayoutSpan(child, dir, panes));
  if (node.dir === dir) {
    return childMins.reduce((sum, n) => sum + n, 0) + Math.max(0, children.length - 1);
  }
  return Math.max(2, ...childMins);
}

function findDirectAxisLeaf(node, dir, prefer = 'end') {
  if (!node) return null;
  if (node.type === 'pane') return node.paneId || node.id || null;
  if (node.dir === dir) return null;
  const children = node.children || [];
  if (!children.length) return null;
  const ordered = prefer === 'end' ? [...children].reverse() : children;
  for (const child of ordered) {
    const found = findDirectAxisLeaf(child, dir, prefer);
    if (found) return found;
  }
  return null;
}

function collectLayoutPaneIds(node, panes = null, out = new Set()) {
  if (!node) return out;
  if (node.type === 'pane') {
    if (node.paneId && (!panes || panes.has(node.paneId))) out.add(node.paneId);
    return out;
  }
  for (const child of node.children || []) collectLayoutPaneIds(child, panes, out);
  return out;
}

function collectDomPaneIds(el, out = new Set()) {
  if (!el) return out;
  if (el.classList?.contains('seam-pane') && el.dataset?.paneId) out.add(el.dataset.paneId);
  const nested = el.querySelectorAll?.('.seam-pane[data-pane-id]');
  if (nested) {
    for (const paneEl of nested) {
      if (paneEl.dataset?.paneId) out.add(paneEl.dataset.paneId);
    }
  }
  return out;
}

function collectDividerSegments(node, domNode, panes = null, fallbackX = 0, fallbackY = 0, out = [], path = []) {
  if (!node || !domNode || node.type === 'pane') return out;
  if (!domNode.classList?.contains('seam-split')) return out;
  const splitX = Number.isInteger(node.x) ? node.x : fallbackX;
  const splitY = Number.isInteger(node.y) ? node.y : fallbackY;
  const rawChildren = node.children || [];
  const activeEntries = [];
  for (let origIdx = 0; origIdx < rawChildren.length; origIdx++) {
    const child = rawChildren[origIdx];
    if (child && (child.type !== 'pane' || !panes || panes.has(child.paneId))) {
      activeEntries.push({ child, origIdx });
    }
  }
  const branches = [];
  const dividers = [];
  for (const el of domNode.children) {
    if (el.classList?.contains('seam-branch')) branches.push(el);
    else if (el.classList?.contains('seam-divider')) dividers.push(el);
  }
  if (branches.length !== activeEntries.length || dividers.length !== Math.max(0, activeEntries.length - 1)) {
    return out;
  }
  let cursorX = splitX;
  let cursorY = splitY;
  for (let idx = 0; idx < activeEntries.length; idx++) {
    const { child, origIdx } = activeEntries[idx];
    const childX = Number.isInteger(child.x) ? child.x : cursorX;
    const childY = Number.isInteger(child.y) ? child.y : cursorY;
    const childW = child.width || 1;
    const childH = child.height || 1;
    collectDividerSegments(child, branches[idx].firstElementChild, panes, childX, childY, out, [...path, origIdx]);
    if (idx < dividers.length) {
      if (node.dir === 'row') {
        const divX = childX + childW;
        out.push({
          dir: 'row',
          path,
          index: origIdx,
          siblingCount: rawChildren.length,
          divider: dividers[idx],
          leftBranch: branches[idx],
          rightBranch: branches[idx + 1],
          leftNode: child,
          rightNode: activeEntries[idx + 1].child,
          x: divX,
          y1: splitY,
          y2: splitY + (node.height || childH),
        });
        cursorX = divX + 1;
      } else {
        const divY = childY + childH;
        out.push({
          dir: 'col',
          path,
          index: origIdx,
          siblingCount: rawChildren.length,
          divider: dividers[idx],
          leftBranch: branches[idx],
          rightBranch: branches[idx + 1],
          leftNode: child,
          rightNode: activeEntries[idx + 1].child,
          y: divY,
          x1: splitX,
          x2: splitX + (node.width || childW),
        });
        cursorY = divY + 1;
      }
    }
  }
  return out;
}

function findLayoutJunctions(segments) {
  const vs = segments.filter((seg) => seg.dir === 'row');
  const hs = segments.filter((seg) => seg.dir === 'col');
  const byKey = new Map();
  for (const v of vs) {
    for (const h of hs) {
      if (h.y < v.y1 - 1 || h.y > v.y2 || v.x < h.x1 - 1 || v.x > h.x2) continue;
      let anchor = null;
      if (v.x === h.x1 - 1) anchor = { divider: h.divider, side: 'left' };
      else if (v.x === h.x2) anchor = { divider: h.divider, side: 'right' };
      else if (h.y === v.y1 - 1) anchor = { divider: v.divider, side: 'top' };
      else if (h.y === v.y2) anchor = { divider: v.divider, side: 'bottom' };
      if (!anchor) continue;
      const key = v.x + ':' + h.y;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { x: v.x, y: h.y, vSegments: new Set(), hSegments: new Set(), anchor };
        byKey.set(key, entry);
      }
      entry.vSegments.add(v);
      entry.hSegments.add(h);
    }
  }
  return [...byKey.values()].map((entry) => ({
    x: entry.x,
    y: entry.y,
    vSegments: [...entry.vSegments],
    hSegments: [...entry.hSegments],
    anchor: entry.anchor,
  }));
}

/** Multi-pane Seam tiling workbench session backed by `/ws/window-stream/:windowId`. */
export class SeamWindowSession {
  constructor(global, {
    container,
    target,
    onFocus = () => {},
    onState = () => {},
    onTitle = () => {},
    onFontSize = () => {},
    onFontDelta = () => {},
    onContext = () => {},
    onAction = () => {},
    onPaneCount = () => {},
    onStageViewChange = () => {},
    onStickyModifierChange = () => {},
    onStickyStateChange = () => {},
    visible = true,
    stageMode = 'tile',
    cockpitLayout = 'right',
    ribbonWidthPct = 68,
    stageGroup = null,
    stageGroups = null,
    activeStageGroupId = null,
    initialPaneId = null,
    hasSavedStageView = false,
    fontSize,
    fontDelta,
    webglRetentionRegistry = null,
  }) {
    this.global = global;
    this.container = container;
    this.target = validateWindowTarget(target);
    if (!this.target) throw new Error('无效的窗口目标');
    this.onFocus = onFocus;
    this.onState = onState;
    this.onTitle = onTitle;
    this.onFontSize = onFontSize;
    this.onFontDelta = onFontDelta;
    this.onContext = onContext;
    this.onAction = onAction;
    this.onPaneCount = typeof onPaneCount === 'function' ? onPaneCount : () => {};
    this.onStageViewChange = typeof onStageViewChange === 'function' ? onStageViewChange : () => {};
    this.onStickyModifierChange = typeof onStickyModifierChange === 'function' ? onStickyModifierChange : () => {};
    this.onStickyStateChange = typeof onStickyStateChange === 'function' ? onStickyStateChange : () => {};
    this.visible = visible;
    this.status = 'connecting';
    this.disposed = false;
    this.epoch = 0;
    this.attempt = 0;
    this.inputVersion = 0;
    this.sizeLease = 'owner';
    this.inputAllowed = true;
    this.foreignClient = false;
    this.soloClient = true;
    this.paneLeases = null;
    this.sizeOverridden = false;
    this._passive = false;
    this._multiClientLayoutSupported = false;
    this._paneLevelLeaseSupported = false;
    this._viewportDemandTimer = null;
    this._lastViewportDemandSig = null;
    this.stickyModifiers = createStickyModifiersState();
    this.stickyCtrl = false;
    this._mobileKeyboardLift = 0;
    this._leaseCollapsed = false;
    this._leasePending = false;
    this._lastLeaseMode = 'owner';
    this.zoomed = false;
    this.stageMode = ['tile', 'cockpit', 'deck', 'ribbon', 'workplane'].includes(stageMode) ? stageMode : 'tile';
    this.cockpitLayout = ['right', 'left', 'both', 'edge'].includes(cockpitLayout) ? cockpitLayout : 'right';
    this.ribbonWidthPct = [55, 68, 82].includes(Number(ribbonWidthPct)) ? Number(ribbonWidthPct) : 68;
    this.stageGroup = deserializeStageGroup(stageGroup);
    this._initialStageGroup = Boolean(this.stageGroup);
    this.stageGroups = deserializeStageGroups(stageGroups);
    this.activeStageGroupId = (typeof activeStageGroupId === 'string' && this.stageGroups.some((g) => g.id === activeStageGroupId))
      ? activeStageGroupId
      : null;
    if (!this.stageGroups.length && this.stageGroup && countStagePanes(this.stageGroup) >= 2) {
      const migrated = upsertStageGroup([], { root: this.stageGroup, activePaneId: this.activePaneId });
      this.stageGroups = migrated.groups;
      this.activeStageGroupId = migrated.activeGroupId;
    } else if (this.activeStageGroupId && !this.stageGroup) {
      const activeEntry = this.stageGroups.find((g) => g.id === this.activeStageGroupId);
      if (activeEntry) this.stageGroup = activeEntry.root;
    }
    this._hasSavedStageView = Boolean(hasSavedStageView || stageMode !== 'tile' || this._initialStageGroup || this.stageGroups.length > 0);
    this._initialPaneId = typeof initialPaneId === 'string' && /^%\d+$/.test(initialPaneId) ? initialPaneId : null;
    this._tmuxDrivenStage = false;
    this._lastAutoRezoomAt = 0;
    this._paneSummaries = new Map();
    this._locateFlashTimers = new Map();
    this._pendingStageSplit = null;
    this._pendingStageNewPane = null;
    this._confirmedStageNewPanes = new Map();
    this._pendingStageNewSelect = null;
    this._wingOrderCtrl = createStableOrderController({ settleMs: 3000 });
    this._wingHoverFrozen = false;
    this._wingPointerActive = false;
    this._wingPointerReleaseTimer = null;
    this._wingPointerSafetyTimer = null;
    this._wingPointerCleanup = null;
    this._wingSettleTimer = null;
    this._paneLastFocusedAt = new Map();
    this._focusClock = 0;
    this._deferredCardRefreshPending = false;
    this._dirtyAgentVisualsWhileParked = false;
    this._dirtySpatialCardsWhileParked = false;
    this._zoomBorderRows = null;
    this.workplaneState = { panX: 0, panY: 0, zoom: 1, positions: new Map() };
    this._prevNonZoomMode = this.stageMode === 'cockpit' || this.stageMode === 'deck' ? 'tile' : this.stageMode;
    this._autoSqueezedToDeck = false;
    this._edgeDrawerOpen = false;
    this._pendingZoomTarget = null;
    this._pendingPaneExit = false;
    this._draggingPaneId = null;
    this.activePaneId = null;
    this._localActivePaneId = null;
    this._serverActivePaneId = null;
    this._pendingSelectPane = null;
    this.windowCols = 80;
    this.windowRows = 24;
    this.layoutTree = null;
    this.layoutString = '';
    this.layoutCols = null;
    this.layoutRows = null;
    this.layoutZoomed = false;
    this._layoutSyncPending = false;
    this.lastRequestedSize = null;
    this._stageLayoutSupported = false;
    this._parkedStageSupported = false;
    this.serverStagePaneIds = [];
    this._pendingStageSwitch = null;
    this._lastEvacuateSig = null;
    this._lastBackingSizeByPane = new Map();
    this._backingResizeTimers = new Map();
    this._stageSplitSizeTimer = null;
    this._lastStageSplitSizeSig = null;
    this._stageLayoutOverrideActive = false;
    this._stageLayoutTimer = null;
    this.lastRequestedStageSize = null;
    this._savedTileEnv = null;
    this._resizeHistory = new Set();
    this._resizeHistoryEnv = null;
    this._settledViewportEnv = null;
    this._mobilePaneDrawerOpen = false;
    this.cleanups = [];
    this.panes = new Map();
    this.context = null;
    this.contextRequest = null;
    this._treeTopologyKey = null;
    this._draggingDivider = false;
    this._activeDragCleanup = null;
    this._dragCommitGuardTimer = null;
    this._resizeSplitsSupported = false;
    this._junctionCleanups = [];
    this.parked = false;
    this._webglAttachHandle = null;
    this._webglRetentionRegistry = webglRetentionRegistry || getHiddenWebglRetentionRegistry();
    this._stableFitScheduler = null;
    this._lastFitContainerSize = null;
    this._pendingAcks = new Map();
    this._paneInputSeqs = new Map();
    this._ackTimer = null;
    this._lastFocusSig = null;
    this._spatialFlipUntil = 0;
    this._deferredCardRefreshTimer = null;
    this._windowSlideAnim = null;
    this._windowSlideGen = 0;
    this._lastObservedHostSize = { width: 0, height: 0 };

    const doc = global.document;
    const mobile = !!global.MobileUI?.isMobile();
    const typo = global.Theme?.getTerminalTypography?.() || {};
    this._lastMobileMode = mobile;
    this.nativeTerminal = !mobile && nativeTerminalAvailable(global);
    this.nativeTransitions = this.nativeTerminal && nativeTerminalTransitionsAvailable(global);
    const baseFont = typo.fontSize || (mobile ? 13 : 14);
    this.fontDelta = Number.isFinite(fontDelta)
      ? Math.max(-8, Math.min(8, Math.round(fontDelta)))
      : (Number.isFinite(fontSize) ? Math.max(-8, Math.min(8, Math.round(fontSize) - baseFont)) : 0);
    this.fontSize = Math.max(mobile ? 11 : 8, Math.min(22, Number.isFinite(fontDelta) ? (baseFont + this.fontDelta) : (fontSize || baseFont)));
    this.lineHeight = typo.lineHeight || 1.2;
    this.cursorStyle = typo.cursorStyle || 'block';
    this.cursorBlink = typo.cursorBlink !== false;
    this.fontReady = false;
    this.rendererPrepared = true;

    this.stage = doc.createElement('div');
    this.stage.className = 'seam-stage';
    this.stage.dataset.perfServer = this.target.serverId;
    this.leaseBar = doc.createElement('div');
    this.leaseBar.className = 'seam-lease-bar';
    this.leaseBar.hidden = true;
    this.mobilePaneBar = doc.createElement('div');
    this.mobilePaneBar.className = 'seam-mobile-panes';
    this.mobilePaneBar.setAttribute('role', 'tablist');
    this.mobilePaneBar.setAttribute('aria-label', '窗格切换');
    this.mobilePaneBar.hidden = true;
    this.treeHost = doc.createElement('div');
    this.treeHost.className = 'seam-tree-host';
    this.viewport = doc.createElement('div');
    this.viewport.className = 'seam-viewport';
    this.viewport.append(this.treeHost, this.leaseBar);
    this.stage.append(this.mobilePaneBar, this.viewport);
    container.append(this.stage);

    this._listen(container, 'pointerdown', onFocus, true);
    this._listen(doc, 'pointerdown', (event) => {
      if (this._mobilePaneDrawerOpen && this.mobilePaneBar && !this.mobilePaneBar.contains(event.target)) {
        this._closeMobilePaneDrawer();
      }
    }, true);
    this._listen(doc, 'keydown', (event) => {
      if (event.key === 'Escape' && this._mobilePaneDrawerOpen) {
        event.preventDefault();
        this._closeMobilePaneDrawer();
      }
    });
    this._listen(this.treeHost, 'pointerdown', (event) => {
      if (event.button !== 0 && event.pointerType !== 'touch') return;
      if (!event.target?.closest?.('.seam-cockpit-wing, .seam-edge-drawer, .seam-edge-strip, .seam-deck-back')) return;
      this._beginWingPointerGuard();
    }, true);
    this._listen(container, 'focusin', onFocus);
    this._listen(container, 'wheel', (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault(); event.stopPropagation();
      this.wheelDelta = (this.wheelDelta || 0) + event.deltaY;
      global.clearTimeout(this.wheelTimer);
      this.wheelTimer = global.setTimeout(() => {
        if (!this.disposed && this.wheelDelta) {
          this.setFontSize(this.fontSize + (this.wheelDelta < 0 ? 1 : -1));
        }
        this.wheelDelta = 0;
      }, 150);
    }, { capture: true, passive: false });

    const themeSync = () => {
      if (this.disposed) return;
      const theme = global.Theme?.getTerminalTheme?.();
      const allowTransparency = Boolean(global.Theme?.isBackdropActive?.() || (global.Theme?.getTransparency?.() || 0) > 0);
      const colorScheme = global.Theme?.getColorScheme?.() || 'dark';
      const minContrast = resolveMinimumContrastRatio(colorScheme);
      for (const pane of this.panes.values()) {
        if (pane.term) {
          pane.term.options.theme = theme;
          pane.term.options.allowTransparency = allowTransparency;
          pane.term.options.minimumContrastRatio = minContrast;
        }
        if (pane.mode2031Subscribed && !pane.isRich && this.status === 'live' && this._isPaneInputAllowed(pane.paneId) && pane.hydrated && !pane.restoring) {
          this._sendInput(pane.paneId, mode2031SequenceFor(colorScheme), false);
        }
      }
      this._scheduleNativeGeometry();
    };
    const typographySync = () => {
      if (this.disposed) return;
      const next = global.Theme?.getTerminalTypography?.();
      if (!next) return;
      const mobile = this._isMobile();
      const baseFont = next.fontSize || (mobile ? 13 : 14);
      this.fontSize = Math.max(mobile ? 11 : 8, Math.min(22, baseFont + (this.fontDelta || 0)));
      this.lineHeight = next.lineHeight || 1.2;
      this.cursorStyle = next.cursorStyle || 'block';
      this.cursorBlink = next.cursorBlink !== false;
      for (const pane of this.panes.values()) {
        if (!pane.term) continue;
        pane.term.options.fontSize = this.fontSize;
        pane.term.options.lineHeight = this.lineHeight;
        pane.term.options.cursorStyle = this.cursorStyle;
        pane.term.clearTextureAtlas?.();
      }
      this._syncInputGates();
      this._resetResizeGuard();
      this.fit();
    };
    const resetFontDelta = () => {
      if (this.disposed) return;
      this.fontDelta = 0;
      this.onFontDelta(0);
      typographySync();
    };
    this._listen(doc, 'tmux-theme-change', themeSync);
    this._listen(doc, 'tmux-transparency-change', themeSync);
    this._listen(doc, 'tmux-wallpaper-change', themeSync);
    this._listen(doc, 'tmux-typography-change', typographySync);
    this._listen(doc, 'anymux-reset-font-offsets', resetFontDelta);
    const onSpatialSnapshotChanged = () => {
      if (this.disposed) return;
      this._refreshSpatialCards({ deferDuringFlip: true });
    };
    const onTeamSplitIntent = (event) => {
      if (this.disposed) return;
      const detail = event?.detail || {};
      this.recordStageSplitIntent(
        detail.direction === 'bottom' ? 'bottom' : 'right',
        detail.targetPaneId || this.activePaneId,
        detail.paneId || '',
      );
    };
    this._listen(this.global, 'anymux:team-snapshot', onSpatialSnapshotChanged);
    this._listen(this.global, 'anymux:team-split-intent', onTeamSplitIntent);
    this._listen(this.global, 'pane-git-updated', onSpatialSnapshotChanged);
    this._listen(this.global, 'anymux-locate-pane', (event) => {
      const detail = event?.detail || {};
      if (detail.serverId && detail.serverId !== this.target.serverId) return;
      if (detail.windowId && detail.windowId !== this.target.windowId) return;
      this.flashLocatePane(detail.paneId);
    });
    this._listen(this.global, 'anymux-new-pane', (event) => {
      const detail = event?.detail || {};
      if (detail.serverId && detail.serverId !== this.target.serverId) return;
      if (detail.windowId && detail.windowId !== this.target.windowId) return;
      this._requestAddPane(detail.options || {});
    });

    this._bindStageMenus();

    const handleViewportResize = () => {
      const mobileNow = this._isMobile();
      if (this.nativeTransitions) this._clearNativeFlipRestBoxes({ cancelAnimations: true });
      if (mobileNow !== this._lastMobileMode) {
        this._lastMobileMode = mobileNow;
        for (const pane of this.panes.values()) {
          const ta = pane?.term?.textarea;
          if (!ta) continue;
          if (mobileNow) {
            if (doc.activeElement !== ta || !doc.documentElement?.classList?.contains('mobile-keyboard-open')) {
              ta.setAttribute('inputmode', 'none');
            }
          } else {
            ta.removeAttribute('inputmode');
          }
        }
        this._switchNativeRenderer(!mobileNow && nativeTerminalAvailable(global));
        this._renderTree();
        this._renderMobilePaneBar();
        this._resetResizeGuard();
        this._reportPaneFocus();
      }
      this.fit();
    };
    if (global.ResizeObserver) {
      this.resizeObserver = new global.ResizeObserver(() => {
        const hostW = this.treeHost?.clientWidth || 0;
        const hostH = this.treeHost?.clientHeight || 0;
        const sizeChanged = hostW !== this._lastObservedHostSize.width || hostH !== this._lastObservedHostSize.height;
        if (sizeChanged) {
          this._lastObservedHostSize = { width: hostW, height: hostH };
          if (this.nativeTransitions) this._clearNativeFlipRestBoxes({ cancelAnimations: true });
        }
        if (this.stageMode === 'cockpit' && this.cockpitLayout !== 'edge' && this.panes.size > 1) {
          const squeezed = this._shouldSqueezeDeck();
          if (squeezed !== this._autoSqueezedToDeck) {
            this._autoSqueezedToDeck = squeezed;
            this._renderTree({ animate: true });
          }
        }
        this.fit();
      });
      this.resizeObserver.observe(this.treeHost);
    }
    this._listen(global, 'resize', handleViewportResize);
    if (global.visualViewport) this._listen(global.visualViewport, 'resize', handleViewportResize);
    this._listen(global, 'anymux-native-terminal-change', () => {
      this.nativeTransitions = !this._isMobile() && nativeTerminalTransitionsAvailable(global);
      this._switchNativeRenderer(!this._isMobile() && nativeTerminalAvailable(global));
    });
    if (typeof global.webkit?.messageHandlers?.anymuxNativeTerminal?.postMessage === 'function') {
      const updateGeometry = () => this._scheduleNativeGeometry();
      const handleWebFocus = (event) => {
        if (!isNativeTerminalTransient(event.target)) this.nativeKeyboardPane = null;
        updateGeometry();
      };
      this._listen(doc, 'scroll', updateGeometry, true);
      this._listen(doc, 'focusin', handleWebFocus);
      this._listen(doc, 'fullscreenchange', updateGeometry);
      this._listen(doc, 'transitionend', updateGeometry);
      this._listen(doc, 'animationend', updateGeometry);
      this._listen(doc, 'toggle', updateGeometry, true);
      this._nativeObservedNodes = new WeakSet();
      if (global.MutationObserver) {
        this.nativeGeometryObserver = new global.MutationObserver((mutations) => this._handleNativeGeometryMutations(mutations));
      }
      if (global.ResizeObserver) {
        this.nativeResizeObserver = new global.ResizeObserver(updateGeometry);
      }
      this._observeNativeGeometry();
    }

    if (!this.nativeTerminal) this._prepareFonts();
    this.ready = Promise.resolve().then(() => {
      if (this.disposed || !container.isConnected) return;
      if (this.visible && !this.ws) this._connect();
    });
  }

  get term() {
    const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    return active?.term || null;
  }

  get hydrated() {
    if (!this.panes.size) return false;
    const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    return Boolean(active?.isRich || active?.hydrated);
  }

  _listen(element, name, handler, options) {
    element?.addEventListener(name, handler, options);
    this.cleanups.push(() => element?.removeEventListener(name, handler, options));
  }

  _applyReadyFont() {
    this.fontReady = true;
    if (!this.panes.size) return;
    let changed = false;
    for (const pane of this.panes.values()) {
      if (!pane.term || pane.term.options.fontFamily === FONT_FAMILY) continue;
      pane.term.options.fontFamily = FONT_FAMILY;
      pane.term.clearTextureAtlas?.();
      changed = true;
    }
    if (changed) this.fit();
  }

  async _prepareFonts() {
    try {
      const loaded = await (this.global.TerminalFonts?.coreReady(1500) || Promise.resolve(false));
      if (this.disposed) return;
      if (loaded === true) this._applyReadyFont();
      else if (loaded === null) {
        this.global.TerminalFonts.coreReady(0).then((late) => {
          if (late && !this.disposed) this._applyReadyFont();
        }).catch(() => {});
      }
    } catch { /* fallback monospace */ }
  }

  _setStatus(status, message = '', reason = null) {
    this.status = status;
    this.message = message;
    this.reason = reason;
    this._syncInputGates();
    if (!this.disposed) this.onState({ status, message, reason, target: this.target });
  }

  _isPaneInputAllowed(paneId) {
    if (this.paneLeases && paneId && Object.prototype.hasOwnProperty.call(this.paneLeases, paneId)) {
      return Boolean(this.paneLeases[paneId]?.inputAllowed);
    }
    return this.inputAllowed;
  }

  _syncInputGates() {
    const windowLive = this.status === 'live';
    for (const pane of this.panes.values()) {
      if (!pane.term) continue;
      const allowed = windowLive && this._isPaneInputAllowed(pane.paneId);
      const ready = allowed && pane.hydrated && !pane.restoring;
      if (!ready) pane.lineEditor?.reset();
      // Keep disableStdin false across in-place live resize/resync snapshots so mobile WebKit/Chrome
      // does not dismiss an open soft keyboard when xterm's helper textarea momentarily toggles readOnly.
      const keepStdin = allowed && (pane.hydrated || (pane.restoring && pane.everHydrated));
      const disableStdin = !keepStdin;
      if (pane.term.options.disableStdin !== disableStdin) {
        pane.term.options.disableStdin = disableStdin;
      }
      pane.term.options.cursorBlink = ready && pane.paneId === this.activePaneId && this.cursorBlink;
    }
    this._scheduleNativeGeometry();
  }

  _canSendPaneInput(entry) {
    return this.status === 'live' && Boolean(entry?.term || entry?.nativePlaceholder)
      && entry.hydrated && !entry.restoring && this._isPaneInputAllowed(entry.paneId);
  }

  _url() {
    const global = this.global;
    const { serverId, instanceId, sessionId, windowId, clientId } = this.target;
    const path = global.Api.nodeUrl(serverId, '/ws/window-stream/' + encodeURIComponent(windowId));
    const grid = this._measureWindowGrid();
    const params = {
      instanceId,
      sessionId,
      clientId,
      cols: String(grid.cols || this.windowCols || 80),
      rows: String(grid.rows || this.windowRows || 24),
      device: this._isMobile() ? 'mobile' : 'desktop',
      ack: '1',
      protocol: '1',
      ...(this._passive ? { passive: '1' } : {}),
    };
    const focusPane = this.activePaneId || this.target.paneId;
    if (focusPane) params.paneId = focusPane;
    if (this._isMobile()) {
      params.visiblePanes = focusPane || 'active';
    } else if (this._isSpatialFocusMode()) {
      const stageIds = this.stageGroup ? [...collectStagePaneIds(this.stageGroup)] : [];
      const trustedStage = stageIds.length >= 2 || (stageIds.length === 1 && this.activePaneId && stageIds[0] === this.activePaneId);
      params.visiblePanes = trustedStage ? stageIds.join(',') : (focusPane || 'active');
    }
    const query = new URLSearchParams(params);
    const auth = global.Auth?.wsTokenParam?.();
    if (auth) for (const [key, value] of new URLSearchParams(auth)) query.set(key, value);
    return (global.location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + global.location.host + path + '?' + query;
  }

  _connect() {
    if (this.disposed || this.status === 'exited' || this.status === 'invalid' || this.status === 'detached') return;
    if (!this.visible) { this._setStatus('disconnected', '窗口已暂停显示'); return; }
    const epoch = ++this.epoch;
    const current = () => !this.disposed && epoch === this.epoch;
    this.serverReady = false;
    this.layoutReceived = false;
    this.zoomed = false;
    this.layoutCols = null;
    this.layoutRows = null;
    this.layoutZoomed = false;
    this._layoutSyncPending = false;
    this._stageLayoutOverrideActive = false;
    this.lastRequestedStageSize = null;
    this._pendingZoomTarget = null;
    this._resizeSplitsSupported = false;
    this._multiClientLayoutSupported = false;
    this._paneLevelLeaseSupported = false;
    this._parkedStageSupported = false;
    this.serverStagePaneIds = [];
    this._pendingStageSwitch = null;
    this._lastEvacuateSig = null;
    this._lastBackingSizeByPane.clear();
    this._cancelBackingResizeTimers();
    this._cancelStageSplitSizeTimer();
    this._lastStageSplitSizeSig = null;
    this._lastViewportDemandSig = null;
    this._cancelViewportDemandTimer();
    this._pendingPanesChanged = false;
    this._pendingSelectPane = this._localActivePaneId || null;
    this._settledViewportEnv = null;
    this._lastFocusSig = null;
    this._cancelResizeTimer();
    this._resetResizeGuard();
    for (const pane of this.panes.values()) {
      pane.hydrated = Boolean(pane.isRich);
      pane.everHydrated = Boolean(pane.isRich);
      pane.restoring = false;
      pane.lastSeq = null;
      pane.pendingWrites = [];
      pane.pendingBytes = 0;
      pane.snapshotAssembly = null;
      pane._pendingSnapshot = null;
      pane._pendingOutput = [];
      pane._pendingOutputBytes = 0;
      pane.historyLoading = false;
      pane.historyRequestedLines = 0;
      pane.nativeScroll = null;
    }
    this._setStatus('connecting', this.attempt ? '正在重新连接' : '正在连接');

    this.nativeGeometrySignature = null;
    this.nativeFailure = null;
    const url = this._url();
    const ws = this.nativeTerminal
      ? createNativeTerminalSocket(this.global, url, (event) => {
        if (current()) this._handleNativeEvent(event);
      })
      : createWindowSocket(this.global, url, this.target.serverId,
        this.localStreamFailed ? null : () => { this.localStreamFailed = true; });
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.connectTimer = this.global.setTimeout(() => {
      if (!current()) return;
      if (ws.localIpc) this.localStreamFailed = true;
      this._drop(true, '连接超时');
    }, 20_000);
    ws.onopen = () => {};
    ws.onmessage = (event) => {
      if (!current()) return;
      try {
        if (typeof event.data !== 'string') {
          this._handleBinaryFrame(decodeWindowBinaryFrame(event.data), epoch);
          return;
        }
        const message = JSON.parse(event.data);
        if (message.type === 'ready' || message.type === 'size-lease') {
          this._handleLeaseMessage(message);
        } else if (message.type === 'layout') {
          this._handleLayoutMessage(message);
        } else if (message.type === 'pane-summary') {
          this._handlePaneSummaryMessage(message);
        } else if (message.type === 'pane-exit') {
          if (this.panes.has(message.paneId)) {
            this._pendingPanesChanged = true;
            this._pendingPaneExit = true;
          }
          this._disposePane(message.paneId);
        } else if (message.type === 'input-ack') {
          /* idempotent input ACK acknowledged */
        } else if (message.type === 'clipboard' && typeof message.data === 'string') {
          this.copy(message.data);
        } else if (message.type === 'exit' || message.type === 'window-exit') {
          this._pause(message.reason || (message.type === 'window-exit' ? 'window_closed' : undefined));
        } else if (message.type === 'error') {
          if (message.code === 'WINDOW_NOT_FOUND' || message.code === 'SESSION_NOT_FOUND') {
            this._pause('window_closed');
          } else {
            this._drop(message.retryable === true, message.message || '无法连接窗口');
          }
        }
      } catch (error) {
        this._drop(false, error.message || '窗口流协议无效');
      }
    };
    ws.onclose = (event) => {
      if (!current()) return;
      if (event.code === 1000) this._pause(event.reason === 'window closed' ? 'window_closed' : undefined);
      else {
        const permanent = ws.native ? [1002, 1008, 1009, 1013] : [1008, 1013];
        this._drop(!permanent.includes(event.code), this.nativeFailure || '连接已断开');
      }
    };
    ws.onerror = () => {};
    try { ws.open?.(); } catch { this._drop(true, '无法连接原生终端'); }
  }

  _switchNativeRenderer(nativeTerminal) {
    this.nativeTransitions = Boolean(nativeTerminal) && nativeTerminalTransitionsAvailable(this.global);
    if (nativeTerminal === this.nativeTerminal || this.disposed || this.parked || !this.visible) return;
    this.nativeTerminal = nativeTerminal;
    this.nativeTransitions = nativeTerminal && nativeTerminalTransitionsAvailable(this.global);
    this.nativeCellMetrics = null;
    this.nativeFocusRequest = null;
    this.nativeKeyboardPane = null;
    this._disconnect();
    this._observeNativeGeometry();
    if (!nativeTerminal && !this.fontReady) this._prepareFonts();
    for (const entry of this.panes.values()) {
      if (entry.isRich) continue;
      this._teardownPaneRenderer(entry);
      entry.hydrated = false;
      this._ensurePaneRenderer(entry);
    }
    this.refresh();
  }

  _isIgnoredNativeBodyChild(node) {
    if (!node || node.nodeType !== 1) return true;
    if (node === this.container) return true;
    return Boolean(node.matches?.(NATIVE_GEOMETRY_IGNORED_BODY_CHILDREN));
  }

  _observeNativeNode(node, { childList = false } = {}) {
    if (!node || node.nodeType !== 1 || !this.nativeGeometryObserver) return;
    if (!this._nativeObservedNodes) this._nativeObservedNodes = new WeakSet();
    if (this._nativeObservedNodes.has(node)) return;
    this._nativeObservedNodes.add(node);
    this.nativeGeometryObserver.observe(node, {
      subtree: false,
      childList,
      attributes: true,
      attributeFilter: NATIVE_GEOMETRY_ATTR_FILTER,
    });
  }

  _handleNativeGeometryMutations(mutations) {
    if (!this.nativeTerminal || this.parked || !this.visible || this.disposed) return;
    const body = this.global.document?.body;
    let relevant = false;
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        relevant = true;
        continue;
      }
      if (mutation.type !== 'childList') continue;
      const isBody = mutation.target === body;
      for (const node of mutation.addedNodes || []) {
        if (node?.nodeType !== 1) continue;
        if (isBody) {
          if (this._isIgnoredNativeBodyChild(node)) continue;
          this._observeNativeNode(node, { childList: false });
          relevant = true;
        } else {
          if (node.matches?.(NATIVE_GEOMETRY_ANCESTOR_OVERLAY_SELECTOR)) {
            this._observeNativeNode(node, { childList: false });
          }
          relevant = true;
        }
      }
      for (const node of mutation.removedNodes || []) {
        if (node?.nodeType !== 1) continue;
        if (isBody && this._isIgnoredNativeBodyChild(node)) continue;
        relevant = true;
      }
    }
    if (relevant) this._scheduleNativeGeometry();
  }

  _observeNativeGeometry() {
    this.nativeGeometryObserver?.disconnect();
    this.nativeResizeObserver?.disconnect();
    this._nativeObservedNodes = new WeakSet();
    if (!this.nativeTerminal || this.parked || !this.visible || this.disposed) return;
    const doc = this.global.document;
    const body = doc?.body;
    if (this.nativeGeometryObserver && body) {
      let cursor = this.container;
      while (cursor && cursor !== body && cursor !== doc.documentElement) {
        this._observeNativeNode(cursor, { childList: true });
        for (const child of cursor.children || []) {
          if (child.matches?.(NATIVE_GEOMETRY_ANCESTOR_OVERLAY_SELECTOR)) {
            this._observeNativeNode(child, { childList: false });
          }
        }
        if (cursor.classList?.contains('ms-app')) break;
        cursor = cursor.parentElement;
      }
      const appRoot = doc.querySelector?.('.ms-app');
      if (appRoot) this._observeNativeNode(appRoot, { childList: true });
      this._observeNativeNode(body, { childList: true });
      for (const child of body.children || []) {
        if (!this._isIgnoredNativeBodyChild(child)) {
          this._observeNativeNode(child, { childList: false });
        }
      }
    }
    if (this.nativeResizeObserver) {
      for (const target of [this.container, this.viewport, this.treeHost]) {
        if (target) this.nativeResizeObserver.observe(target);
      }
      for (const entry of this.panes.values()) {
        if (entry.el) this.nativeResizeObserver.observe(entry.el);
        if (entry.nativePlaceholder) this.nativeResizeObserver.observe(entry.nativePlaceholder);
      }
    }
  }

  _scheduleNativeGeometry() {
    if (!this.nativeTerminal || !this.ws?.native || this.disposed || this.parked || !this.visible || this.nativeGeometryTimer != null) return;
    const update = () => {
      this.nativeGeometryTimer = null;
      this._syncNativeGeometry();
    };
    this.nativeGeometryTimer = typeof this.global.requestAnimationFrame === 'function'
      ? this.global.requestAnimationFrame(update) : this.global.setTimeout(update, 0);
  }

  _clearNativeFlipRestBoxes({ cancelAnimations = false } = {}) {
    for (const entry of this.panes.values()) {
      if (entry.nativePlaceholder?._flipRestBox) delete entry.nativePlaceholder._flipRestBox;
    }
    if (cancelAnimations && this.treeHost) {
      this.treeHost.querySelectorAll('.seam-pane, .seam-stage-ghost').forEach((el) => {
        el.getAnimations?.().forEach((a) => a.cancel());
      });
    }
  }

  _extractPaneViewportLines(paneId, maxLines = 40) {
    const entry = paneId ? this.panes.get(paneId) : null;
    const buf = entry?.term?.buffer?.active;
    if (!buf || typeof buf.getLine !== 'function') return '';
    const start = Math.max(0, Number.isInteger(buf.viewportY) ? buf.viewportY : (buf.length - (entry.term.rows || maxLines)));
    const rows = Math.min(maxLines, entry.term.rows || maxLines);
    const lines = [];
    for (let i = start; i < start + rows && i < buf.length; i += 1) {
      lines.push(buf.getLine(i)?.translateToString?.(true) || '');
    }
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines.join('\n');
  }

  _buildWindowSlideTransition({ dir = 1, kind = 'enter' } = {}) {
    const stageRect = this.viewport?.getBoundingClientRect?.();
    if (!stageRect || !(stageRect.width > 0) || !(stageRect.height > 0)) return null;
    const stageClip = { x: stageRect.left, y: stageRect.top, width: stageRect.width, height: stageRect.height };
    const cx = stageRect.left + stageRect.width / 2;
    const cy = stageRect.top + stageRect.height / 2;
    const incoming = [];
    const outgoing = [];
    const restBoxes = [];
    for (const pane of this.panes.values()) {
      if (!pane.nativePlaceholder?.isConnected) continue;
      const r = pane.nativePlaceholder.getBoundingClientRect?.();
      if (!r || !(r.width > 0) || !(r.height > 0)) continue;
      const pivotX = cx - r.left;
      const pivotY = cy - r.top;
      if (kind === 'exit') {
        outgoing.push({
          paneId: pane.paneId,
          dx: 0,
          dy: -dir * 18,
          scale: 0.985,
          opacity: 0,
          pivotX,
          pivotY,
        });
      } else {
        incoming.push({
          paneId: pane.paneId,
          dx: 0,
          dy: dir * 20,
          scale: 0.985,
          opacity: 0.18,
          pivotX,
          pivotY,
        });
        restBoxes.push({
          pane,
          box: { x: r.left, y: r.top, width: r.width, height: r.height },
        });
      }
    }
    if (!incoming.length && !outgoing.length) return null;
    return {
      transition: {
        durationMs: kind === 'exit' ? 260 : 220,
        stageClip,
        incoming,
        outgoing,
      },
      restBoxes,
    };
  }

  _seedNativeRestBoxes(restBoxes, durationMs = 220) {
    const until = Date.now() + durationMs + 80;
    for (const item of restBoxes || []) {
      if (item?.pane?.nativePlaceholder) {
        item.pane.nativePlaceholder._flipRestBox = { box: item.box, until };
      }
    }
  }

  _playNativeWindowEnterAnimation(dir = 1, { durationMs = 220, restBoxes = [] } = {}) {
    const gen = (this._windowSlideGen = (this._windowSlideGen || 0) + 1);
    if (this._windowSlideAnim && typeof this._windowSlideAnim.cancel === 'function') {
      this._windowSlideAnim.cancel();
    }
    this._windowSlideAnim = null;
    this._seedNativeRestBoxes(restBoxes, durationMs);
    const cleanup = () => {
      if (this.disposed || this._windowSlideGen !== gen) return;
      this._windowSlideAnim = null;
      for (const item of restBoxes || []) {
        if (item?.pane?.nativePlaceholder?._flipRestBox) {
          delete item.pane.nativePlaceholder._flipRestBox;
        }
      }
      if (this.nativeTerminal && !this.parked && this.visible) {
        this._scheduleNativeGeometry();
      }
    };
    if (typeof this.treeHost?.animate !== 'function') {
      cleanup();
      return;
    }
    const anim = this.treeHost.animate(
      [
        { opacity: 0.18, transformOrigin: 'center center', transform: `translate3d(0px, ${(dir * 20).toFixed(1)}px, 0) scale(0.985)` },
        { opacity: 1, transformOrigin: 'center center', transform: 'translate3d(0px, 0px, 0) scale(1)' },
      ],
      { duration: durationMs, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
    );
    this._windowSlideAnim = anim;
    let settled = false;
    const onSettle = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };
    anim.onfinish = onSettle;
    anim.oncancel = onSettle;
  }

  _syncNativeGeometryOrPendingWindowEnter() {
    if (!this.nativeTerminal || this.parked || !this.visible || !this.ws?.native || this.disposed) return;
    const reducedMotion = Boolean(this.global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    const pending = (!reducedMotion && this.nativeTransitions) ? this.global.__anymuxPendingWindowTransition : null;
    if (pending && pending.until > Date.now() && (!pending.windowId || pending.windowId === this.target.windowId)) {
      this.global.__anymuxPendingWindowTransition = null;
      const enterSpec = this._buildWindowSlideTransition({ dir: pending.dir || 1, kind: 'enter' });
      if (enterSpec) {
        this._seedNativeRestBoxes(enterSpec.restBoxes, enterSpec.transition.durationMs);
        this._syncNativeGeometry({ transition: enterSpec.transition });
        this._playNativeWindowEnterAnimation(pending.dir || 1, {
          durationMs: enterSpec.transition.durationMs,
          restBoxes: enterSpec.restBoxes,
        });
        return;
      }
    }
    this._syncNativeGeometry();
  }

  _syncNativeGeometry({ transition = null, forceExitPark = false } = {}) {
    if (!this.nativeTerminal || !this.ws?.native || this.disposed) return;
    const geometry = readNativeTerminalGeometry(
      this.global,
      this.viewport,
      this.panes,
      (pane) => (forceExitPark ? false : this._canSendPaneInput(pane)),
      {
        visible: forceExitPark ? true : (this.visible && !this.parked),
        dragging: forceExitPark ? false : this._draggingDivider,
      },
    );
    const effectiveGeometry = (forceExitPark && transition && !geometry.blocked && !geometry.obscured)
      ? {
        viewport: geometry.viewport,
        blocked: false,
        obscured: false,
        panes: geometry.panes.map((p) => ({
          paneId: p.paneId,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          visible: false,
          inputAllowed: false,
          occlusions: [],
        })),
      }
      : (forceExitPark ? { viewport: geometry.viewport, obscured: true, blocked: true, panes: geometry.panes.map((p) => ({ ...p, visible: false, inputAllowed: false, occlusions: [] })) } : geometry);
    const effectiveTransition = (forceExitPark && (geometry.blocked || geometry.obscured)) ? null : transition;
    const activeElement = this.global.document.activeElement;
    if (!forceExitPark && this.nativeBlocked && !effectiveGeometry.blocked && !this.nativeFocusRequest && activeElement === this.global.document.body) {
      this.nativeFocusRequest = this.nativeKeyboardPane;
    }
    this.nativeBlocked = effectiveGeometry.blocked;
    const { Theme } = this.global;
    const colorScheme = Theme?.getColorScheme?.() || 'dark';
    const allowTransparency = Boolean(Theme?.isBackdropActive?.() || (Theme?.getTransparency?.() || 0) > 0);
    const args = {
      viewport: effectiveGeometry.viewport,
      blocked: effectiveGeometry.blocked,
      obscured: effectiveGeometry.obscured,
      panes: effectiveGeometry.panes,
      focusedPaneId: this.activePaneId,
      theme: {
        ...(Theme?.getOpaqueTerminalTheme?.() || Theme?.getTerminalTheme?.()),
        colorScheme,
        allowTransparency,
        // The panel backdrop already carries the configured tint.
        backgroundOpacity: allowTransparency ? 0 : 1,
        allowUpload: this.global.PanelSlots?.hasPlugin?.('upload', this.target.serverId) ?? true,
        minimumContrastRatio: resolveMinimumContrastRatio(colorScheme),
      },
      typography: { fontFamily: FONT_FAMILY, fontSize: this.fontSize, lineHeight: this.lineHeight, cursorStyle: this.cursorStyle, cursorBlink: this.cursorBlink },
    };
    const appearanceSig = JSON.stringify({ theme: args.theme, typography: args.typography });
    if (appearanceSig !== this._nativeAppearanceSig) {
      this._nativeAppearanceSig = appearanceSig;
      this._nativeAppearanceRev = (this._nativeAppearanceRev || 0) + 1;
    }
    args.appearanceRev = this._nativeAppearanceRev;
    const signature = JSON.stringify(args);
    if (effectiveTransition || signature !== this.nativeGeometrySignature) {
      this.nativeGeometrySignature = signature;
      this.ws.native('geometry', effectiveTransition ? { ...args, transition: effectiveTransition } : args);
    }
    const paneId = !forceExitPark && (this.nativeFocusRequest === true ? this.activePaneId : this.nativeFocusRequest);
    if (paneId && !effectiveGeometry.blocked && effectiveGeometry.panes.some((pane) => pane.paneId === paneId && pane.visible)) {
      this.nativeFocusRequest = null;
      this.ws.native('focus', { paneId });
    }
  }

  _handleNativeEvent(event) {
    if (event.type === 'error') {
      this.nativeFailure = event.message || event.reason || '原生终端连接已断开';
      this.ws.readyState = 2;
      return;
    }
    if (event.type === 'upload' && /^%\d+$/.test(event.paneId) && Array.isArray(event.files)) {
      this._submitNativeUploads(event.paneId, event.files, event.what);
      return;
    }
    if (event.type === 'metrics') {
      if (!(event.cellWidth > 2 && event.cellHeight > 4 && Number.isFinite(event.cellWidth) && Number.isFinite(event.cellHeight))) return;
      if (this.nativeCellMetrics?.width === event.cellWidth && this.nativeCellMetrics?.height === event.cellHeight) return;
      this.nativeCellMetrics = { width: event.cellWidth, height: event.cellHeight };
      this._resetResizeGuard();
      this.fit();
      return;
    }
    const entry = this.panes.get(event.paneId);
    if (!entry?.nativePlaceholder) return;
    if (event.type === 'frame' && event.kind === 'snapshot') {
      this._applySnapshotHistory(entry, event.historyLines || 0, event.historyTotal || 0);
      entry.hydrated = true;
      entry.everHydrated = true;
      entry.restoring = false;
      this._syncHistoryPill(entry);
      this._becameReady();
      return;
    }
    if (this.parked || !this.visible || !entry.nativePlaceholder.isConnected) return;
    if (event.type === 'scroll' && Number.isFinite(event.position) && event.position >= 0 && event.position <= 1) {
      entry.nativeScroll = { position: event.position, alternate: event.alternate === true };
      this._syncHistoryPill(entry);
      this._checkHistoryExpand(entry);
    } else if (event.type === 'focus') {
      this.nativeKeyboardPane = entry.paneId;
      const focused = this.global.document.activeElement;
      if (focused !== this.global.document.body) focused?.blur?.();
      this.selectPane(entry.paneId, { focusNative: false });
      this.onFocus();
    } else if (event.type === 'menu' && Number.isFinite(event.x) && Number.isFinite(event.y)) {
      this._openStageMenu?.(entry.body, event.x, event.y, event.selection);
    } else if ((event.type === 'link' || event.type === 'link-at') && this.status === 'live' && entry.hydrated) {
      const link = event.type === 'link'
        ? this.global.LinkDetect?.parseHyperlink?.(event.url)
        : this.global.FilePreview?.hitTest?.(event.text, event.column);
      if (link?.kind === 'file' || link?.kind === 'ambiguous') {
        this.global.FilePreview?.activateHit?.(link, entry.paneId, { serverId: this.target.serverId, paneId: entry.paneId });
      } else if (link?.kind === 'web') {
        this.ws.native('open-link', { paneId: entry.paneId, url: link.href });
      } else if (link?.kind === 'other') {
        this.global._showToast?.('面板不打开 ' + link.text + ': 链接');
      }
    } else if (event.type === 'shortcut' && typeof event.data === 'string' && (/^[a-z]$/.test(event.data) || event.data === '\\')) {
      const isBackslash = event.data === '\\';
      const upper = isBackslash ? '' : event.data.toUpperCase();
      entry.nativePlaceholder.dispatchEvent(new this.global.KeyboardEvent('keydown', {
        key: isBackslash ? '\\' : (event.shift ? upper : event.data),
        code: isBackslash ? 'Backslash' : 'Key' + upper,
        bubbles: true,
        cancelable: true,
        metaKey: event.meta !== false,
        ctrlKey: event.ctrl === true,
        altKey: event.alt === true,
        shiftKey: event.shift === true,
      }));
    }
  }

  _submitNativeUploads(paneId, items, kind) {
    const files = [];
    for (const item of items.slice(0, 10)) {
      if (typeof item?.name !== 'string' || typeof item.base64 !== 'string' || typeof item.mime !== 'string') continue;
      try {
        const bytes = Uint8Array.from(this.global.atob(item.base64), (char) => char.charCodeAt(0));
        files.push(new this.global.File([bytes], item.name, { type: item.mime }));
      } catch { /* Native upload may be cancelled or invalid. */ }
    }
    if (files.length) this.global.TerminalUpload?.submit?.(this.container, files, kind === 'image' ? 'image' : 'file', paneId);
  }

  _handleLeaseMessage(message) {
    if (message.protocol != null && message.protocol !== 1) throw new Error('窗口流协议版本不匹配');
    if (message.instanceId && message.instanceId !== this.target.instanceId) {
      throw new Error('tmux 实例已变化');
    }
    const prevLease = this.sizeLease;
    const prevSolo = this.soloClient;
    this.sizeLease = message.sizeLease || 'owner';
    this.foreignClient = Boolean(message.foreignClient);
    this.soloClient = typeof message.soloClient === 'boolean'
      ? message.soloClient
      : (this.sizeLease === 'owner' && !this.foreignClient);
    this.paneLeases = message.paneLeases && typeof message.paneLeases === 'object' ? message.paneLeases : null;
    this.sizeOverridden = Boolean(message.sizeOverridden);
    this.inputAllowed = typeof message.inputAllowed === 'boolean' ? message.inputAllowed : this.sizeLease !== 'observer';
    this._leasePending = false;
    if (!this.soloClient) {
      this._pendingZoomTarget = null;
      this._stageLayoutOverrideActive = false;
      this.lastRequestedStageSize = null;
      if (prevSolo && this.activePaneId && !this._localActivePaneId && !this._isMobile()) {
        this._localActivePaneId = this.activePaneId;
      }
    }
    if (this.sizeLease === 'observer' && this._lastLeaseMode !== 'observer') {
      this._leaseCollapsed = false;
    }
    this._lastLeaseMode = this.sizeLease;
    const nextCols = Number.isInteger(message.windowCols) ? message.windowCols : this.windowCols;
    const nextRows = Number.isInteger(message.windowRows) ? message.windowRows : this.windowRows;
    let nextZoomed = typeof message.zoomed === 'boolean' ? message.zoomed : this.zoomed;
    if (this._pendingZoomTarget && Date.now() < this._pendingZoomTarget.until) {
      nextZoomed = this._pendingZoomTarget.value;
    } else if (this._pendingPaneExit && !nextZoomed && this.zoomed && this._isSpatialFocusMode() && this._canDriveTmuxZoom()) {
      nextZoomed = true;
    }
    const geometryChanged = this.layoutReceived && (
      nextCols !== this.layoutCols
      || nextRows !== this.layoutRows
      || nextZoomed !== this.layoutZoomed
    );
    this.windowCols = nextCols;
    this.windowRows = nextRows;
    if (this.layoutReceived) {
      this.zoomed = nextZoomed;
    }
    if (geometryChanged) {
      this._layoutSyncPending = true;
      this._cancelResizeTimer();
    }
    if (prevLease !== this.sizeLease && this.sizeLease === 'owner') {
      this._settledViewportEnv = null;
      this._resetResizeGuard();
    }
    if (message.type === 'ready') {
      this.serverReady = true;
      if (message.inputAck !== undefined) this._inputAckSupported = Boolean(message.inputAck);
      if (message.resizeSplits !== undefined) this._resizeSplitsSupported = Boolean(message.resizeSplits);
      if (message.stageLayout !== undefined) this._stageLayoutSupported = Boolean(message.stageLayout);
      if (message.parkedStage !== undefined) this._parkedStageSupported = Boolean(message.parkedStage);
      if (message.multiClientLayout !== undefined) this._multiClientLayoutSupported = Boolean(message.multiClientLayout);
      if (message.paneLevelLease !== undefined) this._paneLevelLeaseSupported = Boolean(message.paneLevelLease);
    }
    this._syncInputGates();
    this._renderLeaseBar();
    this._renderPaneTakeovers();
    this._renderMobilePaneBar();
    this._becameReady();
    if (!this.soloClient || prevLease !== this.sizeLease) {
      this._scheduleViewportDemand();
    }
    if (!prevSolo && this.soloClient) {
      const preservedPane = this.activePaneId;
      if (!this._isMobile()) this._localActivePaneId = null;
      if (!this.parked && this.visible && this.status === 'live' && this.sizeLease === 'owner' && preservedPane && this.panes.has(preservedPane)) {
        if (this._isMobile()) {
          if (this._canMobileDriveZoom() && !this.zoomed) {
            this.zoomed = true;
            this._pendingZoomTarget = { value: true, paneId: preservedPane, preserveFocus: true, until: Date.now() + 2000 };
            this._syncActivePaneState();
            this._reportPaneFocus();
            this.zoomPane(preservedPane, true);
          }
        } else if (this._parkedStageSupported && this._isSpatialFocusMode()) {
          this._syncActivePaneState();
          this._reportPaneFocus();
          this._syncParkedStageMembership();
        } else if (this._isSpatialFocusMode() && this._isStageSplit()) {
          this._syncActivePaneState();
          this._reportPaneFocus();
          this._scheduleStageLayoutSync({ immediate: true });
        } else if (this._isSpatialFocusMode() && this._canDriveTmuxZoom() && !this.zoomed) {
          this.zoomed = true;
          this._pendingZoomTarget = { value: true, paneId: preservedPane, until: Date.now() + 2000 };
          this._syncActivePaneState();
          this._reportPaneFocus();
          this.zoomPane(preservedPane, true);
        } else if (this._serverActivePaneId && preservedPane !== this._serverActivePaneId) {
          this._send({ type: 'select-pane', paneId: preservedPane });
        }
      }
    } else if (this._isMobile() && prevLease !== this.sizeLease && this.sizeLease === 'owner' && this._canMobileDriveZoom() && !this.zoomed && this.status === 'live' && !this.parked && this.visible && this.activePaneId && this.panes.has(this.activePaneId)) {
      this.zoomed = true;
      this._pendingZoomTarget = { value: true, paneId: this.activePaneId, preserveFocus: true, until: Date.now() + 2000 };
      this._syncActivePaneState();
      this._reportPaneFocus();
      this.zoomPane(this.activePaneId, true);
    }
  }

  _handleLayoutMessage(message) {
    const isFirstLayout = !this.layoutReceived;
    this.layoutReceived = true;
    this._layoutSyncPending = false;
    if (this._dragCommitGuardTimer != null) {
      this.global.clearTimeout(this._dragCommitGuardTimer);
      this._dragCommitGuardTimer = null;
    }
    if (Number.isInteger(message.windowCols)) {
      this.windowCols = message.windowCols;
      this.layoutCols = message.windowCols;
    }
    if (Number.isInteger(message.windowRows)) {
      this.windowRows = message.windowRows;
      this.layoutRows = message.windowRows;
    }
    const panes = Array.isArray(message.panes) ? message.panes : [];
    if (Boolean(message.zoomed) && Number.isInteger(this.windowCols) && Number.isInteger(this.windowRows)) {
      const zoomedPane = panes.find((p) => p
        && Number.isInteger(p.width) && Number.isInteger(p.height)
        && p.width === this.windowCols
        && this.windowRows >= p.height
        && (this.windowRows - p.height) <= 2);
      if (zoomedPane) this._zoomBorderRows = this.windowRows - zoomedPane.height;
    }
    const liveIds = new Set(panes.map((item) => item.id));
    const serverStageIds = Array.isArray(message.stagePaneIds)
      ? message.stagePaneIds.filter((id) => liveIds.has(id))
      : panes.filter((item) => item.parked !== true).map((item) => item.id);
    this.serverStagePaneIds = serverStageIds;
    const hasParkedPanes = panes.some((item) => item.parked === true);
    if (this._pendingStageSwitch) {
      const ps = this._pendingStageSwitch;
      const settled = (ps.paneId && serverStageIds.includes(ps.paneId)
        && (!ps.targetPaneId || !serverStageIds.includes(ps.targetPaneId)))
        || (ps.paneId && !liveIds.has(ps.paneId))
        || Date.now() >= ps.until;
      if (settled) {
        this._pendingStageSwitch = null;
        this._resetResizeGuard();
      }
    }
    const addedIds = panes.map((item) => item.id).filter((id) => !this.panes.has(id));
    const paneRemoved = Boolean(this._pendingPaneExit) || [...this.panes.keys()].some((id) => !liveIds.has(id));
    const paneAdded = addedIds.length > 0;
    this._pendingPaneExit = false;
    if (isFirstLayout && this._parkedStageSupported && hasParkedPanes && !this._hasSavedStageView && this.stageMode === 'tile') {
      this._prevNonZoomMode = 'tile';
      this.stageMode = 'cockpit';
      if (!this.stageGroup && serverStageIds.length) {
        let root = createStageGroup(serverStageIds[0]);
        for (let i = 1; i < serverStageIds.length; i++) {
          root = insertPaneIntoStageGroup(root, serverStageIds[i - 1], serverStageIds[i], 'right');
        }
        this.stageGroup = root;
      }
    }
    const hadSpatial = this._isSpatialFocusMode();
    const isForeground = !this.parked && this.visible;
    const prevGroupKey = this.stageGroup ? stageGroupTopologyKey(this.stageGroup) : '';

    const fallbackActiveId = (message.activePaneId && liveIds.has(message.activePaneId))
      ? message.activePaneId
      : (panes.find((item) => item.active)?.id || panes[0]?.id || null);

    if (!this.stageGroup && fallbackActiveId) {
      this.stageGroup = createStageGroup(fallbackActiveId);
    }

    const stageNewPanes = this._takeStageNewPaneIntents(addedIds);
    const newPaneId = stageNewPanes.size ? addedIds.filter((id) => stageNewPanes.has(id)).at(-1) : null;
    const standaloneNewPaneId = hadSpatial && stageNewPanes.get(newPaneId)?.mode === 'standalone' ? newPaneId : null;
    const targetNewFocusId = stageNewPanes.get(newPaneId)?.mode === 'standalone' ? standaloneNewPaneId : newPaneId;

    const activePendingSplit = this._pendingStageSplit && Date.now() <= this._pendingStageSplit.until
      ? this._pendingStageSplit
      : null;
    const teamSplitMap = new Map();
    if (addedIds.length && this.global?.AnymuxTeamDock) {
      const snap = this.global.AnymuxTeamDock.getSnapshot?.();
      for (const w of (snap?.workers || [])) {
        if (w?.pane_id && (w.place_mode === 'split-right' || w.place_mode === 'split-bottom')) {
          teamSplitMap.set(w.pane_id, w.place_mode === 'split-bottom' ? 'bottom' : 'right');
        }
      }
    }

    let insertedStagePaneId = null;
    if (hadSpatial && addedIds.length && this.stageGroup) {
      for (const newId of addedIds) {
        if (stageNewPanes.has(newId)) continue;
        const teamDir = teamSplitMap.get(newId) || null;
        const matchesPending = Boolean(activePendingSplit && (!activePendingSplit.paneId || activePendingSplit.paneId === newId));
        if (matchesPending || teamDir) {
          const placement = teamDir || activePendingSplit?.direction || 'right';
          const targetId = (activePendingSplit?.targetPaneId && liveIds.has(activePendingSplit.targetPaneId))
            ? activePendingSplit.targetPaneId
            : (this.activePaneId && liveIds.has(this.activePaneId) ? this.activePaneId : fallbackActiveId);
          this.stageGroups = removePaneFromStageGroups(this.stageGroups, newId);
          this.stageGroup = insertPaneIntoStageGroup(this.stageGroup, targetId, newId, placement);
          insertedStagePaneId = newId;
          if (matchesPending) this._pendingStageSplit = null;
        }
      }
    }
    if (this._pendingStageSplit && (Date.now() > this._pendingStageSplit.until || addedIds.length)) {
      this._pendingStageSplit = null;
    }

    if (hadSpatial && insertedStagePaneId && countStagePanes(this.stageGroup) >= 2) {
      const synced = upsertStageGroup(this.stageGroups, {
        id: this.activeStageGroupId,
        root: this.stageGroup,
        activePaneId: insertedStagePaneId,
      });
      this.stageGroups = synced.groups;
      this.activeStageGroupId = synced.activeGroupId;
    }
    let restoringTile = false;
    for (const [paneId, intent] of stageNewPanes) {
      if (this._placeNewStagePane(paneId, intent, paneId === standaloneNewPaneId)) restoringTile = true;
    }

    const prevStageGroupsSig = JSON.stringify(this.stageGroups || []);
    this.stageGroups = pruneStageGroups(this.stageGroups, liveIds, { preferGroupId: this.activeStageGroupId });
    const stageGroupsChanged = prevStageGroupsSig !== JSON.stringify(this.stageGroups || []);
    if (this.activeStageGroupId) {
      const surviving = this.stageGroups.find((g) => g.id === this.activeStageGroupId);
      if (surviving) {
        this.stageGroup = surviving.root;
      } else {
        this.activeStageGroupId = null;
      }
    }
    this.stageGroup = pruneStageGroup(this.stageGroup, liveIds, fallbackActiveId);
    if (hadSpatial && this.activeStageGroupId && countStagePanes(this.stageGroup) < 2) {
      this.activeStageGroupId = null;
    }
    const nextStageSplit = hadSpatial && countStagePanes(this.stageGroup) > 1;

    let nextZoomed = Boolean(message.zoomed);
    let shouldRezoomActive = false;
    let shouldUnzoomForStageSplit = false;
    let shouldUnzoomForSavedMode = false;
    let explicitTmuxUnzoom = false;
    if (this._pendingZoomTarget) {
      const target = this._pendingZoomTarget;
      const canDriveZoom = isForeground && this.sizeLease === 'owner' && panes.length > 1
        && (this._canMobileDriveZoom(panes.length) || (this.soloClient && !this._isMobile() && !nextStageSplit));
      const waitingForRestore = target.restoreLayout != null;
      const matched = !waitingForRestore && nextZoomed === target.value && (!target.paneId || message.activePaneId === target.paneId);
      if ((!canDriveZoom && target.value === true) || (target.paneId && !liveIds.has(target.paneId)) || Date.now() >= target.until || matched) {
        this._pendingZoomTarget = null;
        if (matched) this._resetResizeGuard();
      } else {
        if (waitingForRestore && !nextZoomed && target.restoreLayout !== (message.layoutString || '')) {
          this._zoomAddedPaneAfterRestore(target);
        }
        nextZoomed = target.value;
      }
    }
    if (this._isMobile()) {
      if (isForeground && this._canMobileDriveZoom(panes.length) && !nextZoomed && panes.length > 1) {
        const now = Date.now();
        if (isFirstLayout || paneRemoved || paneAdded) {
          nextZoomed = true;
          shouldRezoomActive = true;
        } else if (!this._lastAutoRezoomAt || (now - this._lastAutoRezoomAt >= 2000)) {
          this._lastAutoRezoomAt = now;
          nextZoomed = true;
          shouldRezoomActive = true;
        }
      }
    } else if (!isForeground || !this.soloClient) {
      // Parked/hidden or multi-client/external-client window: stageMode is isolated per client,
      // so background/peer zoom/unzoom transitions never alter stageMode or send tmux zoom commands.
    } else if (this._parkedStageSupported) {
      // Under Option C2, Cockpit/Deck/Stage-Split use full-size parked windows on @0
      // instead of tmux zoom-pane toggling. If @0 happens to still be zoomed from a
      // pre-migration state, clear zoom cleanly when entering spatial mode.
      if (nextZoomed && hadSpatial && this.sizeLease === 'owner' && !this._isMobile()) {
        nextZoomed = false;
        shouldUnzoomForSavedMode = true;
      }
    } else if (standaloneNewPaneId && this.sizeLease === 'owner' && !this._isMobile() && panes.length > 1) {
      nextZoomed = true;
      shouldRezoomActive = true;
    } else if (nextStageSplit) {
      if (nextZoomed && this.sizeLease === 'owner' && !this._isMobile()) {
        nextZoomed = false;
        shouldUnzoomForStageSplit = true;
      }
    } else if (hadSpatial && this._tmuxDrivenStage && !nextZoomed && this.zoomed && !nextStageSplit && !paneRemoved && !paneAdded) {
      this.stageMode = this._prevNonZoomMode || 'tile';
      this._tmuxDrivenStage = false;
      explicitTmuxUnzoom = true;
    } else if (hadSpatial && !nextZoomed) {
      // tmux clears window_zoomed_flag automatically on kill-pane / split-window or external pane switches;
      // preserve the user's spatial stageMode and re-zoom the active pane (rate-limited for spontaneous unzooms).
      if (panes.length > 1 && this.sizeLease === 'owner' && !this._isMobile()) {
        const now = Date.now();
        if (isFirstLayout || paneRemoved || paneAdded) {
          nextZoomed = true;
          shouldRezoomActive = true;
        } else if (!this._lastAutoRezoomAt || (now - this._lastAutoRezoomAt >= 2000)) {
          this._lastAutoRezoomAt = now;
          nextZoomed = true;
          shouldRezoomActive = true;
        }
      }
    } else if (nextZoomed && panes.length > 1 && !hadSpatial && !targetNewFocusId) {
      if (isFirstLayout && this._hasSavedStageView) {
        if (this.sizeLease === 'owner' && !this._isMobile()) {
          nextZoomed = false;
          shouldUnzoomForSavedMode = true;
        }
      } else {
        this._prevNonZoomMode = this.stageMode;
        this._tmuxDrivenStage = true;
        this.stageMode = 'cockpit';
        this.stageGroup = createStageGroup(message.activePaneId || fallbackActiveId);
      }
    }
    this.zoomed = nextZoomed;
    this.layoutZoomed = this.zoomed;
    this._autoSqueezedToDeck = this._shouldSqueezeDeck();
    this.layoutString = message.layoutString || '';
    this.layoutTree = message.tree || null;
    const activeFromPanes = panes.find((item) => item.active)?.id;
    this._serverActivePaneId = message.activePaneId || activeFromPanes || panes[0]?.id || null;
    if (this._localActivePaneId && !liveIds.has(this._localActivePaneId)) {
      this._localActivePaneId = null;
    }
    const prevActivePaneId = this.activePaneId;
    const preserveLocalPane = (this._isMobile() || !this.soloClient) && this._localActivePaneId && liveIds.has(this._localActivePaneId);
    this.activePaneId = insertedStagePaneId && (!this.soloClient || this._isMobile())
      ? (this._localActivePaneId = insertedStagePaneId)
      : (preserveLocalPane ? this._localActivePaneId : this._serverActivePaneId);
    let initialSelectPane = null;
    if (isFirstLayout && this._initialPaneId) {
      const requestedInitial = liveIds.has(this._initialPaneId) ? this._initialPaneId : null;
      this._initialPaneId = null;
      if (requestedInitial) {
        this.activePaneId = requestedInitial;
        if (this._isMobile() || !this.soloClient) {
          this._localActivePaneId = requestedInitial;
        }
        if (this.stageGroup && !containsStagePane(this.stageGroup, requestedInitial) && countStagePanes(this.stageGroup) > 1) {
          this._syncActiveStageGroupEntry({ activePaneId: prevActivePaneId || this._serverActivePaneId });
          const matchedGroup = findStageGroupByPane(this.stageGroups, requestedInitial);
          if (matchedGroup) {
            this.activeStageGroupId = matchedGroup.id;
            this.stageGroup = matchedGroup.root;
            matchedGroup.activePaneId = requestedInitial;
          } else {
            this.activeStageGroupId = null;
            this.stageGroup = createStageGroup(requestedInitial);
          }
        }
        if (requestedInitial !== this._serverActivePaneId) {
          const canZoomInitial = !this._parkedStageSupported && hadSpatial && isForeground && this.soloClient && this.sizeLease === 'owner'
            && !this._isMobile() && panes.length > 1 && !(this.stageGroup && countStagePanes(this.stageGroup) > 1);
          if (canZoomInitial) {
            nextZoomed = true;
            this.zoomed = true;
            this.layoutZoomed = true;
            shouldRezoomActive = true;
            shouldUnzoomForSavedMode = false;
            shouldUnzoomForStageSplit = false;
          } else {
            initialSelectPane = requestedInitial;
            this._pendingSelectPane = requestedInitial;
          }
        }
      }
    }
    const pendingSelect = this._pendingStageNewSelect;
    if (pendingSelect && (pendingSelect.paneId === this._serverActivePaneId || !liveIds.has(pendingSelect.paneId) || Date.now() >= pendingSelect.until)) {
      this._pendingStageNewSelect = null;
    }
    const pendingStageSwitchPane = this._pendingStageSwitch?.paneId || null;
    const pendingZoomPane = this._pendingZoomTarget?.preserveFocus ? this._pendingZoomTarget.paneId : null;
    const preferredPane = targetNewFocusId || pendingStageSwitchPane || pendingZoomPane || this._pendingStageNewSelect?.paneId;
    if (preferredPane) this._focusNewStagePane(preferredPane);
    if (!this.soloClient && !this._localActivePaneId && this.activePaneId && !this._isMobile()) {
      this._localActivePaneId = this.activePaneId;
    }
    if (this.activePaneId && this.stageGroup && !containsStagePane(this.stageGroup, this.activePaneId) && countStagePanes(this.stageGroup) <= 1) {
      this.stageGroup = createStageGroup(this.activePaneId);
    }
    const nextGroupKey = this.stageGroup ? stageGroupTopologyKey(this.stageGroup) : '';
    const stageGroupMutated = Boolean(standaloneNewPaneId || stageGroupsChanged || (hadSpatial && prevGroupKey && nextGroupKey && prevGroupKey !== nextGroupKey && (insertedStagePaneId || paneRemoved)));

    let panesTopologyChanged = Boolean(this._pendingPanesChanged);
    this._pendingPanesChanged = false;
    for (const paneId of [...this.panes.keys()]) {
      if (!liveIds.has(paneId)) {
        this._paneSummaries.delete(paneId);
        this._lastBackingSizeByPane.delete(paneId);
        this._cancelBackingResizeTimer(paneId);
        this._disposePane(paneId);
        panesTopologyChanged = true;
      }
    }
    for (const meta of panes) {
      const existed = this.panes.has(meta.id);
      const prevCwd = this.panes.get(meta.id)?.meta?.cwd || '';
      const entry = this._ensurePane(meta);
      this._updatePaneMeta(entry, meta, { skipSpatialRefresh: true });
      if (meta.parked !== true) {
        this._lastBackingSizeByPane.delete(meta.id);
        this._cancelBackingResizeTimer(meta.id);
      }
      if (!existed || prevCwd !== (meta.cwd || '')) panesTopologyChanged = true;
    }
    if (panes.length > 1) {
      const desiredOrder = panes.map((m) => m.id);
      const currentOrder = [...this.panes.keys()];
      if (desiredOrder.length === currentOrder.length && desiredOrder.some((id, idx) => id !== currentOrder[idx])) {
        const reordered = new Map();
        for (const id of desiredOrder) {
          const entry = this.panes.get(id);
          if (entry) reordered.set(id, entry);
        }
        this.panes = reordered;
      }
    }
    this._syncChromelessState();

    if (shouldUnzoomForStageSplit && this.activePaneId && this.panes.has(this.activePaneId)) {
      this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
      if (!this._stageLayoutSupported) {
        this.zoomPane(this.activePaneId, false);
      }
    } else if (shouldUnzoomForSavedMode && this.activePaneId && this.panes.has(this.activePaneId)) {
      this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
      this.zoomPane(this.activePaneId, false);
    } else if (shouldRezoomActive && this.activePaneId && this.panes.has(this.activePaneId)) {
      if (standaloneNewPaneId) {
        this._zoomNewStagePane(standaloneNewPaneId, restoringTile);
      } else {
        this._pendingZoomTarget = { value: true, paneId: this.activePaneId, preserveFocus: true, until: Date.now() + 2000 };
        this.zoomPane(this.activePaneId, true);
      }
    } else if (this._parkedStageSupported && standaloneNewPaneId && this._canDriveParkedStage()) {
      const newEntry = this.panes.get(standaloneNewPaneId);
      if (newEntry?.meta?.parked === true || this.serverStagePaneIds.length > 1) {
        this.stageSwitch(standaloneNewPaneId);
      }
    } else if (initialSelectPane && this.status === 'live' && (this.soloClient || this._isMobile() || this.sizeLease === 'owner')) {
      this._pendingSelectPane = null;
      if (this._parkedStageSupported && this._isSpatialFocusMode() && this._canDriveParkedStage()
        && this.panes.get(initialSelectPane)?.meta?.parked === true) {
        this.stageSwitch(initialSelectPane);
      } else {
        this._send({ type: 'select-pane', paneId: initialSelectPane });
      }
    } else if (this._parkedStageSupported && isForeground && this._canDriveParkedStage({ allowConnecting: true }) && !this._pendingStageSwitch) {
      if (this._isSpatialFocusMode()) {
        this._syncParkedStageMembership({ allowConnecting: true });
      } else if (isFirstLayout && (this.stageMode === 'ribbon' || this.stageMode === 'workplane') && serverStageIds.length > 1) {
        this.evacuateOffstage([this.activePaneId || serverStageIds[0]]);
      }
    }
    if (!standaloneNewPaneId && targetNewFocusId) this._selectNewOverviewPane(targetNewFocusId);
    const externalPaneSwitch = Boolean(hadSpatial && prevActivePaneId && this.activePaneId && prevActivePaneId !== this.activePaneId && !this._isMobileSinglePane());
    if (prevActivePaneId && prevActivePaneId !== this.activePaneId && liveIds.has(prevActivePaneId)) {
      this._recordPaneFocusTime(prevActivePaneId);
    }
    if (this.activePaneId && liveIds.has(this.activePaneId)) {
      this._recordPaneFocusTime(this.activePaneId);
    }
    this._renderTree({ animate: Boolean(targetNewFocusId || (paneRemoved && hadSpatial && panes.length > 1) || externalPaneSwitch) });
    if (panesTopologyChanged) this._emitPanesChanged();
    const inFlip = this._spatialFlipUntil > Date.now();
    const isSpatialMulti = this._isSpatialFocusMode() && !this._isMobileSinglePane() && this.panes.size > 1;
    for (const meta of panes) {
      const entry = this.panes.get(meta.id);
      if (!entry) continue;
      if (inFlip && isSpatialMulti && !containsStagePane(this.stageGroup, entry.paneId)) {
        continue;
      }
      this._ensurePaneRenderer(entry, meta);
      if (!entry.isRich && entry.term && !entry.restoring && Number.isInteger(meta.width) && Number.isInteger(meta.height) && meta.width >= 2 && meta.height >= 2 && !this._shouldSkipOffstageLayoutResize(entry, meta)) {
        if (inFlip && entry.everHydrated && (entry.term.cols !== meta.width || entry.term.rows !== meta.height)) {
          entry._flipDeferredResize = { cols: meta.width, rows: meta.height };
          this._scheduleFlipDeferredSafetyFlush();
        } else {
          this._resizePaneTerminal(entry, meta.width, meta.height);
        }
      }
    }

    this._renderLeaseBar();
    this._renderPaneTakeovers();
    this._syncActivePaneState();
    this._renderMobilePaneBar();
    this._publishContext();
    this._syncInputGates();
    this.syncAttention();
    this._becameReady();
    this._reportPaneFocus({ deferSnapshot: Boolean(shouldRezoomActive) });
    this._notifyStageView({ persist: stageGroupMutated });
    if (!this._draggingDivider && this.status === 'live'
      && !(this._spatialFlipUntil > Date.now() && !shouldUnzoomForStageSplit && !shouldUnzoomForSavedMode && !explicitTmuxUnzoom)
      && (this._isMobile() || hadSpatial || this.stageMode === 'cockpit' || this.stageMode === 'deck' || shouldUnzoomForSavedMode || explicitTmuxUnzoom)) {
      this.fit();
      if (shouldUnzoomForStageSplit && this._stageLayoutSupported && !this._stageLayoutOverrideActive && !this._stageLayoutTimer) {
        this.zoomPane(this.activePaneId, false);
      }
    }
    this._scheduleViewportDemand();
  }

  _clearDeferredFlipSnapshot(entry) {
    if (!entry) return;
    entry._flipDeferredSnapshot = null;
    entry._flipDeferredOutputs = [];
    entry._flipDeferredOutputBytes = 0;
  }

  _flushDeferredFlipSnapshot(entry) {
    if (!entry?._flipDeferredSnapshot) return;
    const { frame, epoch } = entry._flipDeferredSnapshot;
    const queuedOutputs = entry._flipDeferredOutputs || [];
    this._clearDeferredFlipSnapshot(entry);
    if (this.disposed || epoch !== this.epoch || !entry.term || !this.panes.has(entry.paneId)) return;
    this._applySnapshotFrame(entry, frame, epoch);
    if (!queuedOutputs.length) return;
    if (entry.restoring) {
      for (const chunk of queuedOutputs) {
        entry.pendingBytes += chunk.byteLength;
        if (entry.pendingBytes > MAX_RENDER_BACKLOG) { this._drop(true, '终端输出积压，正在恢复'); return; }
        entry.pendingWrites.push(chunk);
      }
    } else if (entry.hydrated) {
      for (const chunk of queuedOutputs) {
        this._observeLivePaneOutput(entry, chunk);
        this._queueLiveWrite(entry, chunk, epoch);
      }
    }
  }

  _cancelFlipDeferredSafetyFlush() {
    if (this._flipDeferredFlushTimer != null) {
      this.global.clearTimeout(this._flipDeferredFlushTimer);
      this._flipDeferredFlushTimer = null;
    }
  }

  _scheduleFlipDeferredSafetyFlush() {
    if (this.disposed || this._flipDeferredFlushTimer != null) return;
    const delay = this._spatialFlipUntil > 0
      ? Math.max(16, this._spatialFlipUntil - Date.now() + 120)
      : 120;
    this._flipDeferredFlushTimer = this.global.setTimeout(() => {
      this._flipDeferredFlushTimer = null;
      if (this.disposed) return;
      if (this._spatialFlipUntil > Date.now()) {
        this._scheduleFlipDeferredSafetyFlush();
        return;
      }
      this._flushDeferredFlipSnapshots();
      if (this._flipDeferredFit && !this._draggingDivider) {
        this._flipDeferredFit = false;
        this.fit();
      }
    }, delay);
  }

  _flushDeferredFlipSnapshots({ deferOffstage = false } = {}) {
    if (!(this._spatialFlipUntil > Date.now())) {
      this._cancelFlipDeferredSafetyFlush();
    }
    let hasDeferredOffstage = false;
    for (const entry of this.panes.values()) {
      const isOffstage = !entry.el?.isConnected || Boolean(entry.el.closest?.('.seam-stage-ghost'));
      if (deferOffstage && isOffstage && entry._flipDeferredSnapshot) {
        hasDeferredOffstage = true;
      } else {
        this._flushDeferredFlipSnapshot(entry);
      }
      if (entry._flipDeferredResize) {
        const pending = entry._flipDeferredResize;
        entry._flipDeferredResize = null;
        if (!this.disposed && !entry.isRich && entry.term && !entry.restoring
          && entry.el?.isConnected && !entry.el.closest?.('.seam-stage-ghost')
          && !this._shouldSkipOffstageLayoutResize(entry, { width: pending.cols, height: pending.rows })) {
          this._resizePaneTerminal(entry, pending.cols, pending.rows);
        }
      }
      if (entry._domBlockFillDeferred) {
        entry._domBlockFillDeferred = false;
        if (!entry.webglAddon && entry.term?.element?.isConnected) {
          applyDomBlockFills(entry.term.element);
        }
      }
    }
    if (hasDeferredOffstage) {
      this._scheduleFlipDeferredSafetyFlush();
    }
  }

  _handleBinaryFrame(frame, epoch) {
    let entry = this.panes.get(frame.paneId);
    if (!entry) {
      entry = this._ensurePane({ id: frame.paneId, index: Number(frame.paneId.slice(1)) || 0, active: this.activePaneId === frame.paneId });
      this._ensurePaneRenderer(entry, entry.meta);
    }
    if (entry.isRich) return;
    if (entry._flipDeferredSnapshot && !(this._spatialFlipUntil > Date.now())) {
      this._flushDeferredFlipSnapshot(entry);
    }
    if (frame.kind === 'output') {
      if (!entry.term) {
        if (!entry._pendingSnapshot || entry._pendingSnapshot.epoch !== epoch) return;
        if (entry.lastSeq !== null && frame.seq <= entry.lastSeq) return;
        entry.lastSeq = frame.seq;
        entry._pendingOutputBytes += frame.data.byteLength;
        if (entry._pendingOutputBytes > MAX_RENDER_BACKLOG) { this._drop(true, '终端输出积压，正在恢复'); return; }
        entry._pendingOutput.push(frame.data);
        return;
      }
      if (entry.lastSeq !== null && frame.seq <= entry.lastSeq) return;
      entry.lastSeq = frame.seq;
      if (entry._flipDeferredSnapshot && entry._flipDeferredSnapshot.epoch === epoch) {
        entry._flipDeferredOutputBytes = (entry._flipDeferredOutputBytes || 0) + frame.data.byteLength;
        if (entry._flipDeferredOutputBytes > MAX_RENDER_BACKLOG) { this._drop(true, '终端输出积压，正在恢复'); return; }
        entry._flipDeferredOutputs.push(frame.data);
        return;
      }
      if (entry.restoring) {
        entry.pendingBytes += frame.data.byteLength;
        if (entry.pendingBytes > MAX_RENDER_BACKLOG) { this._drop(true, '终端输出积压，正在恢复'); return; }
        entry.pendingWrites.push(frame.data);
        return;
      }
      if (entry.hydrated) {
        this._observeLivePaneOutput(entry, frame.data);
        this._queueLiveWrite(entry, frame.data, epoch);
      }
      return;
    }

    if (frame.kind === 'snapshot-chunk') {
      if (frame.chunkCount < 1 || frame.chunkIndex >= frame.chunkCount) return;
      let asm = entry.snapshotAssembly;
      if (!asm || asm.seq !== frame.seq || asm.chunkCount !== frame.chunkCount) {
        asm = {
          seq: frame.seq,
          chunkCount: frame.chunkCount,
          cols: frame.cols,
          rows: frame.rows,
          historyLines: frame.historyLines,
          historyTotal: frame.historyTotal,
          parts: new Array(frame.chunkCount),
          received: 0,
          totalBytes: 0,
        };
        entry.snapshotAssembly = asm;
      }
      if (!asm.parts[frame.chunkIndex]) {
        asm.parts[frame.chunkIndex] = frame.data;
        asm.received += 1;
        asm.totalBytes += frame.data.byteLength;
      }
      if (asm.received < asm.chunkCount) return;
      const merged = new Uint8Array(asm.totalBytes);
      let offset = 0;
      for (const part of asm.parts) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
      entry.snapshotAssembly = null;
      frame = {
        kind: 'snapshot',
        paneId: frame.paneId,
        seq: asm.seq,
        cols: asm.cols,
        rows: asm.rows,
        historyLines: asm.historyLines,
        historyTotal: asm.historyTotal,
        data: merged,
      };
    } else {
      entry.snapshotAssembly = null;
    }

    if (!entry.term) {
      this._clearDeferredFlipSnapshot(entry);
      entry._pendingSnapshot = { frame, epoch };
      entry._pendingOutput = [];
      entry._pendingOutputBytes = 0;
      entry.lastSeq = frame.seq;
      this._applySnapshotHistory(entry, frame.historyLines, frame.historyTotal);
      return;
    }

    if (this._spatialFlipUntil > Date.now()
      && entry.everHydrated
      && !entry.restoring) {
      entry._flipDeferredSnapshot = { frame, epoch };
      entry._flipDeferredOutputs = [];
      entry._flipDeferredOutputBytes = 0;
      entry.lastSeq = frame.seq;
      this._applySnapshotHistory(entry, frame.historyLines, frame.historyTotal);
      this._scheduleFlipDeferredSafetyFlush();
      return;
    }

    this._clearDeferredFlipSnapshot(entry);
    this._applySnapshotFrame(entry, frame, epoch);
  }

  _applySnapshotFrame(entry, frame, epoch) {
    entry._flipDeferredResize = null;

    // Snapshot fence (`0x02` or assembled `0x03`): always authoritative over an ordered WebSocket.
    let restoreAnchor = null;
    if (entry.pendingScrollRestore) {
      restoreAnchor = entry.pendingScrollRestore;
    } else if (this._hasValidLockedScrollAnchor(entry)) {
      restoreAnchor = entry.scrollAnchor;
    } else if (entry.everHydrated) {
      restoreAnchor = captureTerminalScrollAnchor(entry.term);
    }
    entry.pendingScrollRestore = restoreAnchor;
    entry.lastSeq = frame.seq;
    this._applySnapshotHistory(entry, frame.historyLines, frame.historyTotal);
    if (!this.parked && entry.term?.options && Number(frame.historyLines) > (entry.term.options.scrollback || DEFAULT_PANE_SCROLLBACK)) {
      entry.term.options.scrollback = Math.min(EXPANDED_PANE_SCROLLBACK, Number(frame.historyLines));
    }
    entry.hydrated = false;
    entry.restoring = true;
    entry.pendingWrites = [];
    entry.pendingBytes = 0;
    entry.echoUntil = 0;
    entry.liveChunks = [];
    entry.liveBytes = 0;
    entry.liveTrailingEsc = false;
    entry.inWindowTitle = false;
    const snapEpoch = (entry.snapshotEpoch = (entry.snapshotEpoch || 0) + 1);
    this._syncInputGates();

    const finishRestore = () => {
      if (this.disposed || epoch !== this.epoch || snapEpoch !== entry.snapshotEpoch || !this.panes.has(entry.paneId)) return;
      entry.hydrated = true;
      entry.everHydrated = true;
      entry.restoring = false;
      entry.pendingScrollRestore = null;
      if (entry.kittyTracker) {
        try {
          const decodedSnap = frame.data.byteLength ? new TextDecoder('utf-8').decode(frame.data) : '';
          entry.kittyTracker.adoptSnapshot(decodedSnap);
        } catch {
          entry.kittyTracker.resetForSnapshot();
        }
      }
      entry._utf8Decoder = null;
      entry.mode2031Subscribed = false;
      entry.mode2031State = { tail: '', pendingSubscribe: false };
      entry.oscColorTail = '';
      entry.mobileModes = createMobileModeTracker();
      const queued = entry.pendingWrites.splice(0);
      entry.pendingBytes = 0;
      for (const chunk of queued) {
        this._observeLivePaneOutput(entry, chunk);
        this._queueLiveWrite(entry, chunk, epoch);
      }
      if (restoreAnchor) {
        const appliedCols = frame.cols || entry.term.cols || 0;
        const appliedRows = frame.rows || entry.term.rows || 0;
        this._applyPaneScrollAnchor(entry, restoreAnchor, { cols: appliedCols, rows: appliedRows });
        const widthMismatch = restoreAnchor.cols > 0 && appliedCols > 0 && restoreAnchor.cols !== appliedCols;
        const keepLocked = Boolean(
          restoreAnchor.locked && (
            !entry.el?.isConnected
            || this.parked
            || !this.visible
            || (widthMismatch && (this._isPendingZoomForPane(entry.paneId) || (restoreAnchor.lockUntil > 0 && Date.now() < restoreAnchor.lockUntil)))
          ),
        );
        if (!keepLocked && entry.scrollAnchor === restoreAnchor) {
          entry.scrollAnchor = { ...restoreAnchor, locked: false, lockUntil: 0 };
        }
      } else {
        syncXtermViewportScroll(entry.term);
        const buf = entry.term.buffer?.active;
        if (buf) entry._lastScrollState = { baseY: Number(buf.baseY) || 0, viewportY: Number(buf.viewportY) || 0 };
      }
      if (Number.isInteger(entry.meta?.width) && Number.isInteger(entry.meta?.height)
        && entry.meta.width >= 2 && entry.meta.height >= 2
        && (entry.term.cols !== entry.meta.width || entry.term.rows !== entry.meta.height)
        && !this._shouldSkipOffstageLayoutResize(entry, entry.meta)) {
        this._resizePaneTerminal(entry, entry.meta.width, entry.meta.height);
      }
      this._syncInputGates();
      this._syncMobileViewportTransform(entry);
      this._syncVisiblePaneRenderer(entry);
      this._syncHistoryPill(entry);
      this._becameReady();
    };

    const hasRis = frame.data.byteLength >= 2 && frame.data[0] === 0x1b && frame.data[1] === 0x63;
    this._withSuppressedScrollHooks(entry, () => {
      if (!hasRis) entry.term.reset();
      if (frame.cols >= 2 && frame.rows >= 2 && (entry.term.cols !== frame.cols || entry.term.rows !== frame.rows)) {
        entry.term.resize(frame.cols, frame.rows);
      }
      syncXtermViewportScroll(entry.term);
    });
    if (frame.data.byteLength === 0) {
      finishRestore();
    } else if (hasRis) {
      const body = frame.data.subarray(2);
      const wrapped = new Uint8Array(2 + SYNC_UPDATE_START.byteLength + body.byteLength + SYNC_UPDATE_END.byteLength);
      wrapped[0] = 0x1b;
      wrapped[1] = 0x63;
      wrapped.set(SYNC_UPDATE_START, 2);
      wrapped.set(body, 2 + SYNC_UPDATE_START.byteLength);
      wrapped.set(SYNC_UPDATE_END, 2 + SYNC_UPDATE_START.byteLength + body.byteLength);
      entry.term.write(wrapped, finishRestore);
    } else {
      entry.term.write(frame.data, finishRestore);
    }
  }

  _ackOutput(paneId, bytes) {
    if (this.disposed || this.status !== 'live' || !(bytes > 0)) return;
    const next = (this._pendingAcks.get(paneId) || 0) + bytes;
    this._pendingAcks.set(paneId, next);
    if (next >= 64 * 1024) {
      this._flushAcks();
      return;
    }
    if (this._ackTimer == null) {
      this._ackTimer = this.global.setTimeout(() => {
        this._ackTimer = null;
        this._flushAcks();
      }, 4);
    }
  }

  _flushAcks() {
    if (this._ackTimer != null) {
      this.global.clearTimeout(this._ackTimer);
      this._ackTimer = null;
    }
    if (!this._pendingAcks.size || this.disposed || this.ws?.readyState !== 1) return;
    for (const [paneId, bytes] of this._pendingAcks.entries()) {
      if (bytes > 0) this._send({ type: 'ack', paneId, bytes });
    }
    this._pendingAcks.clear();
  }

  _queueLiveWrite(entry, bytes, epoch) {
    if (!bytes?.byteLength) return;
    entry.liveBytes += bytes.byteLength;
    if (entry.liveBytes > MAX_RENDER_BACKLOG) {
      this._drop(true, '终端输出积压，正在恢复完整画面');
      return;
    }
    entry.liveChunks.push(maskWindowTitles(entry, bytes));
    if (entry.flushScheduled) return;
    entry.flushScheduled = true;
    const schedule = typeof this.global.queueMicrotask === 'function'
      ? (fn) => this.global.queueMicrotask(fn)
      : (fn) => Promise.resolve().then(fn);
    schedule(() => {
      entry.flushScheduled = false;
      if (this.disposed || epoch !== this.epoch || entry.restoring || !this.panes.has(entry.paneId)) return;
      if (!entry.liveChunks.length) return;
      const chunks = entry.liveChunks.splice(0);
      const echoUntil = entry.echoUntil;
      entry.echoUntil = 0;
      entry.liveBytes = 0;
      if (chunks.length === 1) {
        const len = chunks[0].byteLength;
        entry.term.write(chunks[0], () => {
          if (this.disposed || epoch !== this.epoch) return;
          this._ackOutput(entry.paneId, len);
          if (echoUntil && len <= 4096 && this.global.performance.now() <= echoUntil
            && this.visible && !this.parked && !entry.restoring && entry.webglAddon
            && entry.paneId === this.activePaneId && entry.el.isConnected) {
            flushPendingEcho(entry.term);
          }
        });
      } else {
        let total = 0;
        for (const chunk of chunks) total += chunk.byteLength;
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        entry.term.write(merged, () => {
          if (!this.disposed && epoch === this.epoch) this._ackOutput(entry.paneId, total);
        });
      }
    });
  }

  _reportPaneFocus({ deferSnapshot = false } = {}) {
    if (this.disposed || (!this.layoutReceived && this.status !== 'live') || this.ws?.readyState !== 1 || this._layoutSyncPending) return;
    const focusPaneId = (this.activePaneId && this.panes.has(this.activePaneId))
      ? this.activePaneId
      : (this.panes.keys().next().value || null);
    if (!focusPaneId) return;
    const isMobileSingle = this._isMobileSinglePane();
    const isSpatialSplit = this._isStageSplit();
    const singlePane = !isSpatialSplit && (this.zoomed || this._isSpatialFocusMode() || isMobileSingle);
    let visiblePaneIds = null;
    if (isMobileSingle) visiblePaneIds = [focusPaneId];
    else if (isSpatialSplit) visiblePaneIds = this._stagePaneIds();
    else if (singlePane) visiblePaneIds = [focusPaneId];
    const sig = `${focusPaneId}|${visiblePaneIds ? visiblePaneIds.join(',') : '*'}`;
    if (sig === this._lastFocusSig) return;
    this._lastFocusSig = sig;
    this._send({
      type: 'pane-focus',
      paneId: focusPaneId,
      visiblePaneIds,
      ...(deferSnapshot ? { deferSnapshot: true } : {}),
    });
  }

  _applySnapshotHistory(entry, historyLines, historyTotal) {
    const previous = entry.historyPrevLines || 0;
    if (entry.historyRequestedLines && historyLines <= previous && historyTotal > historyLines) {
      entry.historyExhausted = true;
    } else if (historyLines > previous) {
      entry.historyExhausted = false;
    }
    entry.historyLoading = false;
    entry.historyRequestedLines = 0;
    entry.historyLines = historyLines;
    entry.historyTotal = historyTotal;
  }

  _historyViewport(entry) {
    if (!entry?.nativePlaceholder) return entry?.term?.buffer?.active;
    if (!entry.nativeScroll) return null;
    return {
      type: entry.nativeScroll.alternate ? 'alternate' : 'normal',
      viewportY: entry.nativeScroll.position * entry.historyLines,
    };
  }

  _syncHistoryPill(entry) {
    const pill = entry?.historyPill;
    if (!pill) return;
    const buf = this._historyViewport(entry);
    let label = '';
    if (buf && !entry.isRich && buf.type !== 'alternate') {
      const remaining = (entry.historyTotal || 0) - (entry.historyLines || 0);
      if (entry.historyLoading) {
        label = '正在加载更早历史…';
      } else if (remaining > 0 && Number(buf.viewportY) <= 4 && (entry.historyLines >= 10_000 || entry.historyExhausted)) {
        label = `还有 ${remaining} 行更早历史 · 打开完整历史`;
      }
    }
    if (label && pill.textContent !== label) pill.textContent = label;
    if (pill.hidden === !label) return;
    pill.hidden = !label;
    if (this.nativeTerminal) this._scheduleNativeGeometry();
  }

  _checkHistoryExpand(entry) {
    if (this.disposed || this.status !== 'live' || !entry || entry.isRich || !entry.hydrated || entry.restoring) return;
    if (entry.historyLoading || entry.historyExhausted) return;
    const buf = this._historyViewport(entry);
    if (!buf || buf.type === 'alternate') return;
    if (Number(buf.viewportY) > 24) return;
    const total = entry.historyTotal || 0;
    const loaded = entry.historyLines || 0;
    if (total <= loaded || loaded >= 10_000) {
      this._syncHistoryPill(entry);
      return;
    }
    const now = Date.now();
    if (now - (entry.historyLastAttemptAt || 0) < 1200) return;
    const nextTarget = Math.min(10_000, total, loaded < 5000 ? 5000 : 10_000);
    if (nextTarget <= loaded) return;
    entry.historyLoading = true;
    entry.historyPrevLines = loaded;
    entry.historyRequestedLines = nextTarget;
    entry.historyLastAttemptAt = now;
    if (entry.term?.options && (entry.term.options.scrollback || 0) < nextTarget) {
      entry.term.options.scrollback = nextTarget;
    }
    this._syncHistoryPill(entry);
    this._send({
      type: 'resync',
      paneId: entry.paneId,
      forceSnapshot: true,
      historyLines: nextTarget,
    });
  }

  _becameReady() {
    if (!this.serverReady || !this.layoutReceived || !this.panes.size) return;
    const allHydrated = [...this.panes.values()].every((pane) => pane.isRich || pane.hydrated);
    if (!allHydrated && !this.hydrated) return;
    this.global.clearTimeout(this.connectTimer);
    this.attempt = 0;
    if (this.status !== 'live') this._setStatus('live');
    else this._syncInputGates();
    if (this._pendingSelectPane && this.panes.has(this._pendingSelectPane)) {
      const pendingPane = this._pendingSelectPane;
      this._pendingSelectPane = null;
      if (this._parkedStageSupported && this._isSpatialFocusMode() && this._canDriveParkedStage()
        && this.panes.get(pendingPane)?.meta?.parked === true) {
        this.stageSwitch(pendingPane);
      } else if (this._canMobileDriveZoom()) {
        this.zoomed = true;
        this._pendingZoomTarget = { value: true, paneId: pendingPane, preserveFocus: true, until: Date.now() + 2000 };
        this.zoomPane(pendingPane, true);
      } else if (!this._passive && (this.soloClient || this._isMobile() || this.sizeLease === 'owner' || this._paneLevelLeaseSupported || this._multiClientLayoutSupported)) {
        this._send({ type: 'select-pane', paneId: pendingPane });
      }
    }
    if (this._parkedStageSupported && this._canDriveParkedStage() && !this._pendingStageSwitch && this._isSpatialFocusMode()) {
      this._syncParkedStageMembership();
    }
    this._reportPaneFocus();
    this._publishContext();
    this._scheduleViewportDemand();
    if (this._spatialFlipUntil > Date.now()) {
      this._flipDeferredFit = true;
      this._scheduleFlipDeferredSafetyFlush();
    } else {
      this.fit();
    }
  }

  _createTerminalInstance() {
    const mobile = !!this.global.MobileUI?.isMobile();
    const colorScheme = this.global.Theme?.getColorScheme?.() || 'dark';
    const term = new this.global.Terminal({
      theme: this.global.Theme?.getTerminalTheme?.(),
      minimumContrastRatio: resolveMinimumContrastRatio(colorScheme),
      allowTransparency: Boolean(this.global.Theme?.isBackdropActive?.() || (this.global.Theme?.getTransparency?.() || 0) > 0),
      fontFamily: this.fontReady ? FONT_FAMILY : 'monospace',
      fontSize: this.fontSize,
      lineHeight: this.lineHeight,
      cursorStyle: this.cursorStyle,
      cursorBlink: this.cursorBlink,
      scrollback: DEFAULT_PANE_SCROLLBACK,
      scrollSensitivity: 1.15,
      fastScrollSensitivity: 5,
      overviewRuler: { width: 0 },
      rescaleOverlappingGlyphs: mobile,
      macOptionClickForcesSelection: mobile,
      convertEol: false,
      allowProposedApi: true,
      disableStdin: true,
    });
    const fitAddon = this.global.FitAddon?.FitAddon ? new this.global.FitAddon.FitAddon() : null;
    if (fitAddon) term.loadAddon(fitAddon);
    activateAnymuxUnicodeProvider(term, this.global);
    return { term, fitAddon };
  }

  _teardownPaneRenderer(entry) {
    this._clearHoverTimer(entry);
    entry.inputBatchActive = false;
    entry.inputBatchBuf = '';
    entry.pointerType = null;
    for (const cleanup of entry.cleanups) {
      if (typeof cleanup === 'function') cleanup();
      else cleanup?.dispose?.();
    }
    entry.cleanups = [];
    entry.searchController?.dispose?.();
    entry.searchController = null;
    entry.selectionOverlay?.dispose?.();
    entry.selectionOverlay = null;
    entry.linkMouseSuppressor?.dispose?.();
    entry.linkMouseSuppressor = null;
    entry.linkProvider?.dispose?.();
    entry.linkProvider = null;
    this._disposePaneWebgl(entry);
    entry.term?.dispose?.();
    entry.term = null;
    entry.fitAddon = null;
    entry.nativePlaceholder = null;
    entry.tileHandle?.dispose?.();
    entry.tileHandle = null;
    entry.opened = false;
    entry._pendingSnapshot = null;
    entry._pendingOutput = [];
    entry._pendingOutputBytes = 0;
    entry.body.replaceChildren();
  }

  _ensurePaneRenderer(entry, meta = entry.meta) {
    const kind = meta.kind && meta.kind !== 'terminal' ? meta.kind : 'terminal';
    const payload = kind !== 'terminal' ? (meta.payload || '') : '';
    const isRich = kind !== 'terminal';
    const registry = this.global.TileRegistry || TileRegistry;

    if (isRich) {
      if (entry.isRich && entry.renderedKind === kind && entry.tileHandle) {
        if (entry.renderedPayload !== payload) {
          entry.renderedPayload = payload;
          entry.tileHandle.update?.({
            global: this.global,
            serverId: this.target.serverId,
            windowId: this.target.windowId,
            paneId: entry.paneId,
            kind,
            payload,
            payloadData: parseTilePayload(payload),
            onUpdatePayload: (next) => this.onAction('set-pane-payload', { paneId: entry.paneId, payload: next }),
            onConvertToTerminal: () => this.onAction('set-pane-kind', { paneId: entry.paneId, kind: 'terminal' }),
            onClose: () => (this.panes.size <= 1 ? this.onAction('close-window', { paneId: entry.paneId }) : this.onAction('close-pane', { paneId: entry.paneId })),
          });
        }
        return;
      }
      this._teardownPaneRenderer(entry);
      entry.isRich = true;
      entry.renderedKind = kind;
      entry.renderedPayload = payload;
      entry.hydrated = true;
      entry.everHydrated = true;
      entry.restoring = false;
      entry.el.classList.add('is-rich');
      entry.tileHandle = registry.mount(kind, entry.body, {
        global: this.global,
        serverId: this.target.serverId,
        windowId: this.target.windowId,
        paneId: entry.paneId,
        payload,
        payloadData: parseTilePayload(payload),
        onUpdatePayload: (next) => this.onAction('set-pane-payload', { paneId: entry.paneId, payload: next }),
        onConvertToTerminal: () => this.onAction('set-pane-kind', { paneId: entry.paneId, kind: 'terminal' }),
        onClose: () => (this.panes.size <= 1 ? this.onAction('close-window', { paneId: entry.paneId }) : this.onAction('close-pane', { paneId: entry.paneId })),
      });
      this._installRichMobilePaneSwipe(entry);
      return;
    }

    if (entry.isRich) {
      this._teardownPaneRenderer(entry);
      entry.hydrated = false;
      entry.everHydrated = false;
    }
    entry.isRich = false;
    entry.renderedKind = 'terminal';
    entry.renderedPayload = '';
    entry.el.classList.remove('is-rich');
    if (this.nativeTerminal) {
      if (!entry.nativePlaceholder) {
        entry.nativePlaceholder = this.global.document.createElement('div');
        entry.nativePlaceholder.className = 'seam-native-terminal';
        entry.nativePlaceholder.setAttribute('aria-hidden', 'true');
        entry.body.append(entry.nativePlaceholder);
        if (this.nativeResizeObserver && !this.parked && this.visible && !this.disposed) {
          if (entry.el) this.nativeResizeObserver.observe(entry.el);
          this.nativeResizeObserver.observe(entry.nativePlaceholder);
        }
      }
      entry.opened = true;
      this._scheduleNativeGeometry();
      return;
    }
    if (!entry.body.isConnected) return;
    if (!entry.term) {
      const created = this._createTerminalInstance();
      entry.term = created.term;
      entry.fitAddon = created.fitAddon;
    }
    if (!entry.opened) {
      entry.opened = true;
      openTerminalWithHoistedStyles(entry.term, entry.body);
      this._setupPaneAddonsAndBindings(entry);
      if (entry._pendingSnapshot && entry._pendingSnapshot.epoch === this.epoch) {
        const pending = entry._pendingSnapshot;
        const pendingOut = entry._pendingOutput || [];
        entry._pendingSnapshot = null;
        entry._pendingOutput = [];
        entry._pendingOutputBytes = 0;
        this._applySnapshotFrame(entry, pending.frame, pending.epoch);
        for (const chunk of pendingOut) {
          if (entry.restoring) {
            entry.pendingBytes += chunk.byteLength;
            entry.pendingWrites.push(chunk);
          } else if (entry.hydrated) {
            this._observeLivePaneOutput(entry, chunk);
            this._queueLiveWrite(entry, chunk, pending.epoch);
          }
        }
      } else {
        const useZoomedGrid = this._isSpatialFocusMode()
          && !this._isMobileSinglePane()
          && !this._isStageSplit()
          && this._canDriveTmuxZoom()
          && containsStagePane(this.stageGroup, entry.paneId);
        const useMobileTargetGrid = this._isMobileSinglePane()
          && entry.paneId === this.activePaneId
          && (this._canMobileDriveZoom() || (this._multiClientLayoutSupported && this._isPaneInputAllowed(entry.paneId)));
        const targetGrid = useZoomedGrid
          ? this._expectedZoomedPaneGrid()
          : (useMobileTargetGrid
            ? ((this._hasMeasuredCellMetrics() ? this._measureMobileTargetGrid(entry) : null)
              || (this._canMobileDriveZoom() ? this._expectedZoomedPaneGrid() : null))
            : null);
        if (targetGrid) {
          this._resizePaneTerminal(entry, targetGrid.cols, targetGrid.rows);
        } else if (Number.isInteger(meta?.width) && Number.isInteger(meta?.height) && meta.width >= 2 && meta.height >= 2) {
          this._resizePaneTerminal(entry, meta.width, meta.height);
        }
      }
    }
  }

  _ensurePane(meta) {
    const paneId = meta.id;
    let entry = this.panes.get(paneId);
    if (entry) return entry;

    const doc = this.global.document;
    const isRich = Boolean(meta.kind && meta.kind !== 'terminal');
    const term = null;
    const fitAddon = null;

    const el = doc.createElement('section');
    el.className = 'seam-pane';
    el.dataset.paneId = paneId;

    const rail = doc.createElement('header');
    rail.className = 'seam-rail';
    rail.dataset.contextZone = 'pane-rail';
    rail.dataset.paneId = paneId;

    const num = doc.createElement('span');
    num.className = 'pane-num';
    const agentStateEl = doc.createElement('span');
    agentStateEl.className = 'pane-agent-state';
    agentStateEl.hidden = true;
    const ico = doc.createElement('span');
    ico.className = 'pane-proc-ico';
    const identity = doc.createElement('div');
    identity.className = 'pane-identity';
    const titleEl = doc.createElement('span');
    titleEl.className = 'pane-title';
    titleEl.title = '双击重命名窗格';
    const cmdChip = doc.createElement('span');
    cmdChip.className = 'pane-cmd-chip';
    const ctxEl = doc.createElement('span');
    ctxEl.className = 'pane-ctx';
    const statusBadge = doc.createElement('span');
    statusBadge.className = 'pane-status';
    statusBadge.hidden = true;
    identity.append(titleEl, cmdChip, ctxEl, statusBadge);

    const actions = doc.createElement('div');
    actions.className = 'pane-actions';
    const gitSlot = doc.createElement('div');
    gitSlot.className = 'pane-git-slot';
    gitSlot.dataset.paneId = paneId;
    gitSlot.hidden = true;
    const makePerfBtn = (className, variant) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = className;
      btn.dataset.perfPane = paneId;
      btn.dataset.perfVariant = variant;
      btn.dataset.perfClickable = '1';
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.hidden = true;
      return btn;
    };
    const perfChip = makePerfBtn('pane-rail-perf-chip', 'rail');
    const makeBtn = (action, label, icon, extraClass = '') => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'pane-btn ' + extraClass;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.dataset.paneAction = action;
      btn.innerHTML = icon;
      return btn;
    };
    const splitHBtn = makeBtn('split-h', '左右分窗', PANE_ICONS.splitH, 'is-secondary');
    const splitVBtn = makeBtn('split-v', '上下分窗', PANE_ICONS.splitV, 'is-secondary');
    const unstageBtn = makeBtn('unstage', '退回侧翼', PANE_ICONS.unstage, 'is-secondary');
    unstageBtn.hidden = true;
    const zoomBtn = makeBtn('zoom', '放大/还原窗格', PANE_ICONS.zoom, 'is-secondary');
    const menuBtn = makeBtn('menu', '窗格菜单', PANE_ICONS.more, 'is-pane-menu');
    const closeBtn = makeBtn('close', '关闭窗格', PANE_ICONS.close, 'is-secondary is-close');
    actions.append(splitHBtn, splitVBtn, unstageBtn, zoomBtn, menuBtn, closeBtn);

    const confirmBox = doc.createElement('div');
    confirmBox.className = 'pane-confirm';
    confirmBox.setAttribute('role', 'group');
    confirmBox.setAttribute('aria-label', '确认关闭窗格');
    confirmBox.hidden = true;
    const confirmLabel = doc.createElement('span');
    confirmLabel.className = 'pane-confirm-label';
    confirmLabel.textContent = '关闭窗格?';
    const confirmYes = doc.createElement('button');
    confirmYes.type = 'button';
    confirmYes.className = 'pane-confirm-btn is-danger';
    confirmYes.textContent = '确认';
    const confirmNo = doc.createElement('button');
    confirmNo.type = 'button';
    confirmNo.className = 'pane-confirm-btn';
    confirmNo.textContent = '取消';
    confirmBox.append(confirmLabel, confirmYes, confirmNo);

    rail.append(num, agentStateEl, ico, identity, gitSlot, perfChip, actions, confirmBox);

    const body = doc.createElement('div');
    body.className = 'pane-body';
    body.dataset.contextZone = 'pane-body';
    body.dataset.paneId = paneId;

    const historyPill = doc.createElement('button');
    historyPill.type = 'button';
    historyPill.className = 'wb-history-pill';
    historyPill.hidden = true;
    historyPill.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onAction('history', { paneId });
    });

    const takeovers = doc.createElement('div');
    const takeoverEl = doc.createElement('div');
    takeoverEl.className = 'seam-pane-takeover';
    takeoverEl.hidden = true;

    const chromelessSplit = makeBtn('split-h', '左右分窗', PANE_ICONS.splitH, 'chromeless-pill-btn is-secondary');
    chromelessSplit.insertAdjacentHTML('beforeend', '<span class="chromeless-btn-label">分屏</span>');
    const chromelessGitBtn = doc.createElement('button');
    chromelessGitBtn.type = 'button';
    chromelessGitBtn.className = 'pane-btn chromeless-pill-btn chromeless-git-btn';
    chromelessGitBtn.hidden = true;
    const chromelessPerfBtn = makePerfBtn('pane-btn chromeless-pill-btn chromeless-perf-btn', 'chromeless');
    const chromelessMenuBtn = makeBtn('menu', '窗格菜单', PANE_ICONS.more, 'chromeless-pill-btn');

    const chromelessBar = doc.createElement('div');
    chromelessBar.className = 'seam-chromeless-bar';
    chromelessBar.append(chromelessSplit, chromelessGitBtn, chromelessPerfBtn, chromelessMenuBtn);
    chromelessBar.addEventListener('mousedown', (event) => {
      if (event.target.closest('button')) event.preventDefault();
    });
    chromelessBar.addEventListener('click', (event) => {
      const btn = event.target.closest('button');
      if (!btn) return;
      event.stopPropagation();
      if (btn === chromelessGitBtn) {
        entry.gitSlot?.querySelector('.pane-rail-git-chip, .pane-rail-git-more')?.click();
        return;
      }
      const action = btn.dataset.paneAction;
      if (action === 'split-h') this.onAction('split', { paneId, direction: 'horizontal' });
      else if (action === 'split-v') this.onAction('split', { paneId, direction: 'vertical' });
      else if (action === 'menu') this._openPaneRailMenu(paneId, { anchor: btn });
    });

    let gitSlotObserver = null;
    if (CHROMELESS_ENABLED && typeof this.global.MutationObserver === 'function') {
      gitSlotObserver = new this.global.MutationObserver(() => {
        this._syncChromelessGit(entry);
      });
      gitSlotObserver.observe(gitSlot, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true });
    }

    el.append(rail, chromelessBar, body, historyPill, takeoverEl);
    void takeovers;

    entry = {
      paneId,
      meta: { ...meta },
      el,
      rail,
      chromelessBar,
      chromelessGitBtn,
      gitSlotObserver,
      _locateTimer: null,
      body,
      historyPill,
      takeoverEl,
      takeoverCollapsed: false,
      fitScale: 1,
      userScale: 1,
      _pinchReflowActive: false,
      panX: 0,
      panY: 0,
      num,
      agentStateEl,
      ico,
      titleEl,
      cmdChip,
      ctxEl,
      statusBadge,
      gitSlot,
      actions,
      unstageBtn,
      zoomBtn,
      confirmBox,
      term,
      fitAddon,
      webglAddon: null,
      linkProvider: null,
      tileHandle: null,
      isRich,
      renderedKind: null,
      renderedPayload: null,
      cleanups: [],
      opened: false,
      hydrated: isRich,
      everHydrated: isRich,
      restoring: false,
      lastSeq: null,
      pendingWrites: [],
      pendingBytes: 0,
      liveChunks: [],
      liveBytes: 0,
      flushScheduled: false,
      pointerType: null,
      inputBatchActive: false,
      inputBatchBuf: '',
      pendingHoverSeq: null,
      hoverTimer: null,
      historyTotal: 0,
      historyLines: 0,
      historyLoading: false,
      historyExhausted: false,
      historyRequestedLines: 0,
      historyPrevLines: 0,
      historyLastAttemptAt: 0,
      snapshotAssembly: null,
      _pendingSnapshot: null,
      _pendingOutput: [],
      _pendingOutputBytes: 0,
      kittyTracker: new TerminalKittyKeyboardModeTracker(),
      mobileModes: createMobileModeTracker(),
      selectionOverlay: null,
      mode2031Subscribed: false,
      mode2031State: { tail: '', pendingSubscribe: false },
      oscColorTail: '',
      _utf8Decoder: null,
      webglRecovery: createWebglRecoveryPolicy(),
      searchController: null,
      linkMouseSuppressor: null,
    };

    const focusThisPane = (event) => {
      if (this.disposed) return;
      if (this.activePaneId !== paneId) this.selectPane(paneId);
      else {
        if (entry.nativePlaceholder && body.contains(event.target)) this.focus(paneId);
        this.onFocus();
      }
    };
    el.addEventListener('pointerdown', focusThisPane, true);
    rail.addEventListener('mousedown', (event) => {
      if (event.target.closest('button')) event.preventDefault();
    });
    rail.addEventListener('click', (event) => {
      if (event.target.closest('.pane-git-slot, .pane-rail-perf-chip')) return;
      const btn = event.target.closest('[data-pane-action]');
      if (!btn) {
        focusThisPane();
        if (!this._isMobile()) entry.term?.focus();
        return;
      }
      event.stopPropagation();
      const action = btn.dataset.paneAction;
      if (action === 'split-h') this.onAction('split', { paneId, direction: 'horizontal' });
      else if (action === 'split-v') this.onAction('split', { paneId, direction: 'vertical' });
      else if (action === 'unstage') this.unstagePane(paneId);
      else if (action === 'zoom') this._togglePaneZoom(paneId);
      else if (action === 'menu') this._openPaneRailMenu(paneId, { anchor: btn });
      else if (action === 'close') {
        if (this.panes.size <= 1) this.onAction('close-window', { paneId });
        else {
          actions.hidden = true;
          confirmBox.hidden = false;
          el.classList.add('is-confirming');
          this._syncChromelessState();
          confirmNo.focus({ preventScroll: true });
        }
      }
    });
    const cancelInlineConfirm = () => {
      if (confirmBox.hidden) return;
      confirmBox.hidden = true;
      actions.hidden = false;
      el.classList.remove('is-confirming');
      this._syncChromelessState();
      if (closeBtn.isConnected && !closeBtn.hidden) closeBtn.focus({ preventScroll: true });
      else if (!this._isMobile()) entry.term?.focus?.();
    };
    confirmYes.addEventListener('click', (event) => {
      event.stopPropagation();
      confirmBox.hidden = true; actions.hidden = false; el.classList.remove('is-confirming'); this._syncChromelessState();
      this.onAction('close-pane', { paneId });
    });
    confirmNo.addEventListener('click', (event) => {
      event.stopPropagation();
      cancelInlineConfirm();
    });
    confirmBox.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelInlineConfirm();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        (doc.activeElement === confirmYes ? confirmNo : confirmYes).focus({ preventScroll: true });
      }
    });
    titleEl.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      this.startRenamePane(paneId);
    });

    rail.draggable = true;
    rail.addEventListener('dragstart', (event) => {
      if (this.panes.size < 1 || !this._isPaneInputAllowed(paneId) || event.target?.closest?.('button, input, textarea, select')) {
        event.preventDefault();
        return;
      }
      this._draggingPaneId = paneId;
      const payload = this._buildPaneDragPayload({ paneId, paneIds: [paneId] });
      this.global.__anymuxPaneDrag = payload;
      this.global.document?.body?.classList?.add('is-dragging-pane');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData?.('text/plain', 'stage-pane:' + paneId);
        try {
          event.dataTransfer.setData?.('application/x-anymux-stage-pane', JSON.stringify(payload));
        } catch {
          // Plain-text payload remains available when custom types are restricted.
        }
      }
    });
    rail.addEventListener('dragend', () => {
      this._draggingPaneId = null;
      this._clearPaneDragContext();
      this.treeHost.querySelectorAll('.seam-pane.is-drop-target').forEach((n) => n.classList.remove('is-drop-target'));
    });
    el.addEventListener('dragover', (event) => {
      if (!this._draggingPaneId || this._draggingPaneId === paneId || this.stageMode !== 'tile') return;
      event.preventDefault();
      el.classList.add('is-drop-target');
    });
    el.addEventListener('dragleave', (event) => {
      if (!el.contains(event.relatedTarget)) el.classList.remove('is-drop-target');
    });
    el.addEventListener('drop', (event) => {
      el.classList.remove('is-drop-target');
      if (this.stageMode !== 'tile') return;
      let src = this._draggingPaneId;
      if (!src) {
        const raw = event.dataTransfer?.getData?.('text/plain') || '';
        src = raw.startsWith('stage-pane:') ? raw.slice('stage-pane:'.length) : raw;
      }
      this._draggingPaneId = null;
      if (!src || src === paneId || !this.panes.has(src)) return;
      event.preventDefault();
      this.onAction('swap-panes', { paneId: src, targetPaneId: paneId });
    });

    this.panes.set(paneId, entry);
    return entry;
  }

  _observeLivePaneOutput(entry, bytes) {
    if (!entry || !bytes?.byteLength || this.disposed || this.status !== 'live' || !entry.hydrated || entry.restoring) return;
    let text;
    try {
      text = (entry._utf8Decoder || (entry._utf8Decoder = new TextDecoder('utf-8'))).decode(bytes, { stream: true });
    } catch {
      return;
    }
    if (!text) return;
    entry.kittyTracker?.scan(text);
    if (this._lastMobileMode) {
      scanMobileTerminalModes(entry.mobileModes, text);
    }
    observeTerminalBracketedPasteModeOutput(entry.term, text);

    const canReply = this._isPaneInputAllowed(entry.paneId);
    const isFocused = entry.paneId === this.activePaneId;
    if (isFocused && canReply && (entry.oscColorTail || text.indexOf('\x1b]') !== -1)) {
      const opaqueColors = this.global.Theme?.getOpaqueTerminalTheme?.() || this.global.Theme?.getTerminalTheme?.();
      const colorScan = scanAndReplyOscColorQueries(
        text,
        opaqueColors,
        (reply) => this._sendInput(entry.paneId, reply, false),
        entry.oscColorTail || '',
      );
      entry.oscColorTail = colorScan.tail;
    }

    const modeScan = scanMode2031ReplyDecision(entry.mode2031State, text);
    entry.mode2031State = modeScan.state;
    if (modeScan.decision === 'subscribed') {
      entry.mode2031Subscribed = true;
      if (canReply) {
        const scheme = this.global.Theme?.getColorScheme?.() || 'dark';
        this._sendInput(entry.paneId, mode2031SequenceFor(scheme), false);
      }
    } else if (modeScan.decision === 'unsubscribed') {
      entry.mode2031Subscribed = false;
    }
  }

  openSearch(paneId = this.activePaneId) {
    const entry = paneId && this.panes.get(paneId);
    if (entry?.nativePlaceholder && this.ws?.readyState === 1) {
      this._syncNativeGeometry();
      if (this.nativeBlocked) return false;
      this.ws.native('search', { paneId });
      return true;
    }
    if (!entry || entry.isRich || !entry.term) return false;
    if (!entry.searchController) {
      entry.searchController = createPaneSearchController({
        entry,
        globalObj: this.global,
        onFocusTerminal: () => entry.term?.focus?.(),
      });
    }
    entry.searchController.open();
    return true;
  }

  _setupPaneAddonsAndBindings(entry) {
    const { paneId, term, body, cleanups } = entry;
    const global = this.global;
    const isMac = /Mac|iPhone|iPad|iPod/i.test(String(global.navigator?.platform || global.navigator?.userAgent || ''));

    const coalescedCopy = createOsc52Coalescer((text) => {
      if (!this.disposed && this.status === 'live' && entry.hydrated) this.copy(text);
    });
    cleanups.push(installClipboardHandler(term, (text) => coalescedCopy(text)));
    if (term.onTitleChange) {
      cleanups.push(term.onTitleChange((title) => {
        if (this.disposed) return;
        entry.meta.title = title;
        this._updatePaneMeta(entry, entry.meta);
        if (paneId === this.activePaneId) this.onTitle(title);
      }));
    }
    entry.linkMouseSuppressor = createLinkPtyMouseSuppressor(term, { isMac, globalObj: global });
    cleanups.push(() => { entry.linkMouseSuppressor?.dispose?.(); entry.linkMouseSuppressor = null; });

    entry.lineEditor = installLineEditor({
      term, body,
      enabled: () => !this._isMobile() && this.visible && !this.parked && !entry.composing
        && this.activePaneId === paneId && this.canSendInput(paneId),
      send: (seq) => this.send(seq, true, paneId),
      paste: (text) => this.paste(text, paneId),
    });
    cleanups.push(() => { entry.lineEditor?.dispose(); entry.lineEditor = null; });

    if (typeof term.attachCustomKeyEventHandler === 'function') {
      const keyHandler = createTerminalKeyHandler({
        isMac,
        getKittyFlags: () => entry.kittyTracker?.flags || 0,
        getModifyOtherKeys: () => entry.kittyTracker?.modifyOtherKeys || 0,
        sendInput: (seq) => this.send(seq, true, paneId),
        onSearch: () => this.openSearch(paneId),
        getSelection: () => term.getSelection?.() || '',
        onCopySelection: (sel) => this.copy(stripTerminalSelectionGutter(sel)),
        onScrollViewport: (pos) => {
          entry.scrollAnchor = null;
          if (pos === 'top') term.scrollToTop?.();
          else if (pos === 'bottom') {
            term.scrollToBottom?.();
            syncXtermViewportScroll(term);
          }
        },
        onCtrlInterrupt: () => markTerminalBracketedPasteInterrupted(term),
      });
      term.attachCustomKeyEventHandler(keyHandler);
    }

    entry._hasInputHandler = true;
    cleanups.push(() => { entry._hasInputHandler = false; });
    cleanups.push(installInputHandler(term, (data, user) => {
      if (entry.linkMouseSuppressor?.shouldSuppressReport?.(data)) return;
      if (user) {
        if (entry._programmaticPaste > 0) {
          this.inputVersion++;
          if (this._sendInput(paneId, entry.lineEditor?.input(data) ?? data, false)) entry._programmaticPasteSent = true;
          return;
        }
        if (!entry.composing && !this._duplicateComposition(entry, data)) {
          this.send(entry.lineEditor?.input(data) ?? data, !entry.pointerDispatch, paneId);
        }
      } else if (
        isTerminalFocusReport(data)
        && this.status === 'live'
        && this._isPaneInputAllowed(paneId)
        && entry.hydrated
        && !entry.restoring
      ) {
        this._sendInput(paneId, data, false);
      }
    }));
    if (term.onBinary) {
      cleanups.push(term.onBinary((data) => {
        if (entry.linkMouseSuppressor?.shouldSuppressReport?.(data)) return;
        if (this.status === 'live' && entry.hydrated) {
          if (!entry.pointerDispatch) this.inputVersion++;
          this._sendInput(paneId, data, true);
        }
      }));
    }
    for (const type of ['mousedown', 'mouseup', 'mousemove', 'wheel']) {
      const handler = () => {
        if (type === 'mousedown' || type === 'wheel') this.inputVersion++;
        if (type === 'wheel') entry.scrollAnchor = null;
        entry.pointerDispatch = true;
        entry.pointerType = type;
        global.queueMicrotask(() => {
          entry.pointerDispatch = false;
          entry.pointerType = null;
        });
      };
      body.addEventListener(type, handler, true);
      cleanups.push(() => body.removeEventListener(type, handler, true));
    }
    cleanups.push(installTuiWheelHandler(term, {
      global,
      onBeforeDrain: () => this._beginInputBatch(entry),
      onAfterDrain: () => this._flushInputBatch(entry),
    }));
    this._installCompositionGuard(entry);
    const onMouseUp = () => {
      if (!global.MobileUI?.isMobile()) {
        const selection = term.getSelection?.();
        if (selection) this.copy(stripTerminalSelectionGutter(selection));
      }
    };
    term.element?.addEventListener('mouseup', onMouseUp);
    cleanups.push(() => term.element?.removeEventListener('mouseup', onMouseUp));
    if (term.onRender) {
      cleanups.push(term.onRender((range) => {
        if (!entry.webglAddon && term.element) {
          if (this._spatialFlipUntil > Date.now()) {
            entry._domBlockFillDeferred = true;
            this._scheduleFlipDeferredSafetyFlush();
            return;
          }
          applyDomBlockFills(term.element, range);
        }
      }));
    }
    cleanups.push(installClearScrollbackScrollFix(term));
    if (term.onScroll) {
      cleanups.push(term.onScroll(() => {
        if (entry._suppressScrollHooks > 0) {
          this._syncHistoryPill(entry);
          return;
        }
        const buf = term.buffer?.active;
        if (buf) {
          const nextState = { baseY: Number(buf.baseY) || 0, viewportY: Number(buf.viewportY) || 0 };
          const outputOnly = isOutputOnlyScrollDelta(entry._lastScrollState, nextState);
          entry._lastScrollState = nextState;
          if (!outputOnly && this._isPaneScrollObservable(entry) && !this._isPendingZoomForPane(entry.paneId)) {
            entry.scrollAnchor = null;
          }
        }
        this._checkHistoryExpand(entry);
        this._syncHistoryPill(entry);
      }));
    }
    if (term.onWriteParsed) {
      cleanups.push(term.onWriteParsed(() => this._syncHistoryPill(entry)));
    }
    this._installTouchSelection(entry);

    if ((entry.paneId === this.activePaneId || this.panes.size <= 1) && !(this._spatialFlipUntil > Date.now())) {
      this._attachWebglAddon(entry);
    } else {
      this._scheduleWebglAddons();
    }
    this._attachPaneLinkProvider(entry);
  }

  _webglRetentionKey(entry) {
    const scope = this.target?.windowId || this.target?.sessionId || 'window';
    return `${scope}:${entry.paneId}`;
  }

  _trimInactivePaneScrollback(pane) {
    if (!pane || pane.isRich || !pane.term?.options) return;
    if ((pane.term.options.scrollback || 0) > DEFAULT_PANE_SCROLLBACK) {
      pane.term.options.scrollback = DEFAULT_PANE_SCROLLBACK;
      if ((pane.historyLines || 0) > DEFAULT_PANE_SCROLLBACK) {
        pane.historyLines = DEFAULT_PANE_SCROLLBACK;
      }
      pane.historyExhausted = false;
    }
  }

  _disposePaneWebglImmediate(entry) {
    if (!entry?.webglAddon) return;
    const addon = entry.webglAddon;
    const renderer = entry.term?._core?._renderService?._renderer?.value || addon?._renderer || null;
    const gl = renderer?._gl ?? addon?._renderer?._gl ?? null;
    const canvas = renderer?._canvas ?? gl?.canvas ?? null;
    if (canvas) stopReleasingWebglCanvasBacking(canvas);
    entry.webglAddon = null;
    try { addon.dispose?.(); } catch { /* ignore */ }
    try {
      if (gl && !gl.isContextLost?.()) {
        gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
      }
    } catch { /* ignore */ }
    if (!this.disposed && entry.body?.isConnected && entry.term?.element) {
      applyDomBlockFills(entry.term.element);
    }
  }

  _disposePaneWebgl(entry) {
    if (!entry) return;
    if (entry._retainedWebglKey) {
      const key = entry._retainedWebglKey;
      entry._retainedWebglKey = null;
      this._webglRetentionRegistry.evict(key);
    }
    this._disposePaneWebglImmediate(entry);
  }

  _isPaneConnectedForWebgl(pane) {
    return Boolean(pane && !pane.isRich && pane.term && pane.body?.isConnected && !(pane.el?.isConnected && pane.el.closest?.('.seam-stage-ghost')));
  }

  _connectedTerminalPaneCount() {
    let count = 0;
    for (const pane of this.panes.values()) {
      if (this._isPaneConnectedForWebgl(pane)) count += 1;
    }
    return count;
  }

  _liveWebglPaneCount() {
    let count = 0;
    for (const pane of this.panes.values()) {
      if (pane.webglAddon && !pane._retainedWebglKey) count += 1;
    }
    return count;
  }

  _webglPriorityPanes() {
    const candidates = [];
    for (const pane of this.panes.values()) {
      if (this._isPaneConnectedForWebgl(pane)) candidates.push(pane);
    }
    if (candidates.length <= 1) return candidates;
    const activeId = this.activePaneId;
    candidates.sort((a, b) => {
      if (a.paneId === activeId) return -1;
      if (b.paneId === activeId) return 1;
      return (this._paneLastFocusedAt.get(b.paneId) || 0) - (this._paneLastFocusedAt.get(a.paneId) || 0);
    });
    return candidates.slice(0, MAX_WEBGL_PANES);
  }

  _enforceWebglBudget(prioritySet = null, reserveSlots = 0) {
    const targetSet = prioritySet || new Set(this._webglPriorityPanes());
    for (const pane of this.panes.values()) {
      if (pane.webglAddon && !pane._retainedWebglKey && !targetSet.has(pane)) {
        this._disposePaneWebgl(pane);
      }
    }
    const maxLive = Math.max(0, MAX_WEBGL_PANES - reserveSlots);
    while (this._liveWebglPaneCount() > maxLive) {
      let victim = null;
      let victimScore = Infinity;
      for (const pane of this.panes.values()) {
        if (!pane.webglAddon || pane._retainedWebglKey) continue;
        const score = pane.paneId === this.activePaneId
          ? Infinity
          : (this._paneLastFocusedAt.get(pane.paneId) || 0);
        if (score <= victimScore) {
          victimScore = score;
          victim = pane;
        }
      }
      if (!victim || victim.paneId === this.activePaneId) break;
      this._disposePaneWebgl(victim);
    }
  }

  _attachWebglAddon(entry) {
    if (this.disposed || this.parked || !this.visible || !this.global.WebglAddon || !this._isPaneConnectedForWebgl(entry) || entry.webglAddon) {
      return;
    }
    if (entry.webglRecovery && !entry.webglRecovery.canRetry()) {
      return;
    }
    const priority = this._webglPriorityPanes();
    const prioritySet = new Set(priority);
    if (!prioritySet.has(entry)) {
      if (entry.term?.element) applyDomBlockFills(entry.term.element);
      return;
    }
    this._enforceWebglBudget(prioritySet, 1);
    if (this._liveWebglPaneCount() >= MAX_WEBGL_PANES) {
      if (entry.term?.element) applyDomBlockFills(entry.term.element);
      return;
    }
    this._webglRetentionRegistry.trim?.(Math.max(0, MAX_WEBGL_PANES - (this._liveWebglPaneCount() + 1)));
    try {
      const addon = new this.global.WebglAddon.WebglAddon();
      addon.onContextLoss(() => {
        if (entry.webglAddon !== addon) return;
        entry.webglAddon = null;
        if (entry._retainedWebglKey) {
          this._webglRetentionRegistry.take(entry._retainedWebglKey);
          entry._retainedWebglKey = null;
        }
        try { addon.dispose?.(); } catch { /* ignore */ }
        if (this.disposed) return;
        entry.webglRecovery?.recordLoss();
        if (entry.body?.isConnected) {
          entry.term?.refresh?.(0, Math.max(0, entry.term.rows - 1));
        }
        if (entry.webglRecovery?.canRetry() && !this.parked && this.visible && entry.body?.isConnected) {
          this.global.setTimeout(() => {
            if (!this.disposed && !this.parked && this.visible && entry.term && !entry.webglAddon && entry.body?.isConnected) {
              this._attachWebglAddon(entry);
            }
          }, 120);
        } else if (entry.term?.element) {
          applyDomBlockFills(entry.term.element);
        }
      });
      entry.term.loadAddon(addon);
      entry.webglAddon = addon;
    } catch {
      if (entry.term?.element) applyDomBlockFills(entry.term.element);
    }
  }

  _cancelWebglAttach() {
    if (this._webglAttachHandle == null) return;
    this.global.clearTimeout(this._webglAttachHandle);
    this._webglAttachHandle = null;
  }

  _releaseWebglAddons() {
    this._cancelWebglAttach();
    for (const pane of this.panes.values()) {
      this._disposePaneWebgl(pane);
    }
  }

  _retainPaneWebgl(pane) {
    if (!pane?.webglAddon) return;
    const key = this._webglRetentionKey(pane);
    pane._retainedWebglKey = key;
    const renderer = pane.term?._core?._renderService?._renderer?.value || pane.webglAddon?._renderer || null;
    const canvas = renderer?._canvas ?? renderer?._gl?.canvas ?? null;
    const retained = this._webglRetentionRegistry.retain(key, {
      canvas,
      dispose: () => {
        if (pane._retainedWebglKey === key) pane._retainedWebglKey = null;
        this._disposePaneWebglImmediate(pane);
      },
    });
    if (!retained) {
      pane._retainedWebglKey = null;
      this._disposePaneWebglImmediate(pane);
    }
  }

  _retainHiddenWebglAddons() {
    this._cancelWebglAttach();
    for (const pane of this.panes.values()) {
      this._retainPaneWebgl(pane);
    }
  }

  _syncDisconnectedPaneWebgl(skipPaneIds = null) {
    for (const pane of this.panes.values()) {
      if (skipPaneIds?.has?.(pane.paneId)) continue;
      if (pane.el?.isConnected && pane.el.closest?.('.seam-stage-ghost')) continue;
      if (!pane.body?.isConnected) {
        this._trimInactivePaneScrollback(pane);
        if (pane.webglAddon && !pane._retainedWebglKey) {
          this._retainPaneWebgl(pane);
        }
      }
    }
  }

  _scheduleDeferredPaneRefresh(pane) {
    if (!pane || pane._deferredRefreshScheduled || !pane.term) return;
    pane._deferredRefreshScheduled = true;
    const schedule = typeof this.global.requestAnimationFrame === 'function'
      ? (fn) => this.global.requestAnimationFrame(fn)
      : (fn) => this.global.setTimeout(fn, 0);
    schedule(() => {
      pane._deferredRefreshScheduled = false;
      if (this.disposed || this.parked || !this.visible || this._spatialFlipUntil > Date.now()) return;
      if (this.panes.get(pane.paneId) !== pane || pane.isRich || !pane.term || !pane.el?.isConnected) return;
      pane.term.refresh?.(0, Math.max(0, pane.term.rows - 1));
    });
  }

  _restorePaneWebglIfRetained(pane) {
    if (!pane || pane.isRich || !pane.term || !pane.body?.isConnected) return;
    const key = pane._retainedWebglKey || this._webglRetentionKey(pane);
    const hadRetained = Boolean(pane._retainedWebglKey);
    const taken = this._webglRetentionRegistry.take(key);
    pane._retainedWebglKey = null;
    const restoredCanvas = restoreReleasedPaneWebglCanvas(pane.term);
    if (!pane.webglAddon && this._webglPriorityPanes().includes(pane)) {
      this._scheduleWebglAddons();
    }
    if (taken || hadRetained || restoredCanvas) {
      const dprState = repairPaneWebglCanvasDpr(pane.term);
      if (pane.el?.isConnected) syncXtermViewportScroll(pane.term);
      if (!forceRepaintThroughRenderPause(pane.term) && !restoredCanvas && dprState !== 'repaired') {
        this._scheduleDeferredPaneRefresh(pane);
      }
    } else {
      forceRepaintThroughRenderPause(pane.term);
    }
  }

  _restoreRetainedWebglAndRepaint() {
    for (const pane of this.panes.values()) {
      if (pane.isRich || !pane.term || !pane.el?.isConnected) continue;
      const key = pane._retainedWebglKey || this._webglRetentionKey(pane);
      this._webglRetentionRegistry.take(key);
      pane._retainedWebglKey = null;
      const restoredCanvas = restoreReleasedPaneWebglCanvas(pane.term);
      const dprState = repairPaneWebglCanvasDpr(pane.term);
      syncXtermViewportScroll(pane.term);
      if (!forceRepaintThroughRenderPause(pane.term) && !restoredCanvas && dprState !== 'repaired') {
        this._scheduleDeferredPaneRefresh(pane);
      }
    }
    this._scheduleWebglAddons();
  }

  _scheduleWebglAddons({ forceReschedule = false } = {}) {
    if (this.disposed || this.parked || !this.global.WebglAddon) return;
    if (this._webglAttachHandle != null) {
      if (!forceReschedule) return;
      this.global.clearTimeout(this._webglAttachHandle);
      this._webglAttachHandle = null;
    }
    const remainingFlipMs = this._spatialFlipUntil > 0 ? (this._spatialFlipUntil - Date.now()) : 0;
    const delayMs = remainingFlipMs > 0 ? Math.max(16, remainingFlipMs + 16) : 0;
    this._webglAttachHandle = this.global.setTimeout(() => {
      this._webglAttachHandle = null;
      if (this.disposed || this.parked || !this.visible || !this.global.WebglAddon) return;
      if (this._spatialFlipUntil > Date.now()) {
        this._scheduleWebglAddons();
        return;
      }
      const priority = this._webglPriorityPanes();
      this._enforceWebglBudget(new Set(priority));
      for (const pane of priority) {
        if (pane.body?.isConnected) this._attachWebglAddon(pane);
      }
    }, delayMs);
  }

  _attachPaneLinkProvider(entry) {
    entry.linkProvider?.dispose?.();
    if (!this.global.FilePreview?.registerLinkProvider) return;
    const { serverId, windowId } = this.target;
    const paneId = entry.paneId;
    const source = Object.freeze({
      serverId,
      paneId,
      isCurrent: () => this.status === 'live' && entry.hydrated && this.target.serverId === serverId,
    });
    const panes = () => Promise.resolve([...this.panes.values()].map((item) => ({
      id: item.paneId,
      cwd: item.meta.cwd || '',
      command: item.meta.command || '',
      title: item.meta.title || '',
    })));
    entry.linkProvider = this.global.FilePreview.registerLinkProvider(entry.term, paneId, () => paneId, source, { panes });
  }

  _resolvePaneAgentVisual(entry) {
    const isRich = Boolean(entry.meta?.kind && entry.meta.kind !== 'terminal');
    if (isRich) return { isRich: true, agentInfo: null, resolvedKind: entry.meta.kind };
    const agentIcons = this.global.AgentIcons;
    const agentInfo = this.global.AgentStatus?.getPane?.(this.target.serverId, entry.paneId)
      || agentIcons?.detectFromPane?.(entry.meta)
      || null;
    const resolvedKind = agentIcons
      ? ((agentInfo && (agentInfo.appKind || agentInfo.agentType))
          || agentIcons.resolveKind(entry.meta?.command || entry.meta?.label || '', agentInfo?.agentType))
      : commandKind(entry.meta?.command || entry.meta?.label);
    return { isRich: false, agentInfo, resolvedKind };
  }

  _syncChromelessGit(entry) {
    const btn = entry?.chromelessGitBtn;
    if (!btn) return;
    const slot = entry.gitSlot;
    const primary = (!slot || slot.hidden) ? null : slot.querySelector('.pane-rail-git-chip');
    if (!primary) {
      btn.hidden = true;
      btn.replaceChildren();
      return;
    }
    const svg = primary.querySelector('svg');
    const branch = primary.querySelector('.prg-branch')?.textContent || primary.querySelector('.prg-project')?.textContent || '';
    const dirty = primary.querySelector('.prg-dirty')?.textContent || '';
    const doc = btn.ownerDocument;
    const nodes = [];
    if (svg) nodes.push(svg.cloneNode(true));
    if (branch) {
      const span = doc.createElement('span');
      span.className = 'prg-branch';
      span.textContent = branch;
      nodes.push(span);
    }
    if (dirty) {
      const d = doc.createElement('span');
      d.className = 'prg-dirty';
      d.textContent = dirty;
      nodes.push(d);
    }
    btn.replaceChildren(...nodes);
    btn.title = primary.title || '';
    btn.setAttribute('aria-label', primary.getAttribute('aria-label') || '打开 Git');
    btn.hidden = nodes.length === 0;
  }

  _isPaneChromeless() {
    return CHROMELESS_ENABLED;
  }

  _effectiveRailPx() {
    if (this._isMobile()) return MOBILE_PANE_RAIL_PX;
    return PANE_RAIL_PX;
  }

  _syncChromelessState() {
    this.onPaneCount(this.panes.size);
    if (!CHROMELESS_ENABLED) return;
    let changed = false;
    for (const entry of this.panes.values()) {
      const chromeless = Boolean(this._isPaneChromeless(entry));
      if (chromeless) this._syncChromelessGit(entry);
      if (entry.el.classList.contains('is-chromeless') !== chromeless) {
        entry.el.classList.toggle('is-chromeless', chromeless);
        changed = true;
      }
    }
    if (changed && !this.disposed && this.status === 'live') {
      this._resetResizeGuard();
      this.fit();
    }
  }

  _updatePaneMeta(entry, meta, { skipSpatialRefresh = false } = {}) {
    const prevCwd = entry.meta?.cwd;
    entry.meta = meta && meta !== entry.meta && 'id' in meta
      ? { ...entry.meta, ...meta, label: meta.label ?? null }
      : { ...entry.meta, ...meta };
    const idx = Number.isInteger(entry.meta.index) ? entry.meta.index : Number(entry.paneId.slice(1)) || 0;
    const agentIcons = this.global.AgentIcons;
    const { isRich, agentInfo, resolvedKind } = this._resolvePaneAgentVisual(entry);
    const kind = resolvedKind;

    const numText = String(Number.isInteger(entry.meta.index) ? entry.meta.index + 1 : (Number(entry.paneId.slice(1)) || 1));
    if (entry.num.textContent !== numText) entry.num.textContent = numText;
    const icoClass = 'pane-proc-ico is-' + kind;
    if (entry.ico.className !== icoClass) entry.ico.className = icoClass;
    if (!isRich && agentIcons?.appIcon) {
      const icoKey = 'agent:' + kind;
      if (entry._icoKey !== icoKey) {
        entry._icoKey = icoKey;
        entry.ico.innerHTML = agentIcons.appIcon(kind);
      }
      const st = agentInfo?.status;
      if (st && st !== 'idle' && st !== 'session_ended' && typeof agentIcons.statusIcon === 'function') {
        const stateHtml = agentIcons.statusIcon(st, agentInfo.unread, {
          surface: 'pane-header',
          updatedAt: agentInfo.updatedAt,
          interactiveKind: agentInfo.interactiveKind,
        });
        const stateKey = st + ':' + (agentInfo.interactiveKind || '') + ':' + Boolean(agentInfo.unread) + ':' + Boolean(stateHtml);
        if (entry._agentStateKey !== stateKey) {
          entry._agentStateKey = stateKey;
          entry.agentStateEl.innerHTML = stateHtml;
        }
        const nextHidden = !stateHtml;
        if (entry.agentStateEl.hidden !== nextHidden) entry.agentStateEl.hidden = nextHidden;
      } else {
        if (entry._agentStateKey) {
          entry._agentStateKey = '';
          entry.agentStateEl.innerHTML = '';
        }
        if (!entry.agentStateEl.hidden) entry.agentStateEl.hidden = true;
      }
    } else {
      const icoKey = isRich ? (PANE_ICONS[kind] ? kind : 'rich') : (PANE_ICONS[kind] ? kind : 'shell');
      if (entry._icoKey !== icoKey) {
        entry._icoKey = icoKey;
        entry.ico.innerHTML = PANE_ICONS[icoKey] || PANE_ICONS.shell;
      }
      if (entry._agentStateKey) {
        entry._agentStateKey = '';
        entry.agentStateEl.innerHTML = '';
      }
      if (!entry.agentStateEl.hidden) entry.agentStateEl.hidden = true;
    }

    const parsedPayload = isRich ? parseTilePayload(entry.meta.payload) : null;
    const richFallbackTitle = isRich
      ? (kind === 'diff'
        ? (parsedPayload?.path && parsedPayload.path !== '.' ? 'Git · ' + basenameOf(parsedPayload.path) : 'Git 预览')
        : '[' + kind + '] ' + (parsedPayload?.url || parsedPayload?.path || kind))
      : '';
    let fallbackTitle = entry.meta.title || entry.meta.command || ('窗格 ' + numText);
    if (!isRich && !entry.meta.label && !entry.agentStateEl.hidden && agentIcons?.stripTitle && entry.meta.title) {
      fallbackTitle = agentIcons.stripTitle(entry.meta.title) || fallbackTitle;
    }
    const primaryTitle = entry.meta.label || (isRich ? richFallbackTitle : fallbackTitle);
    if (entry.titleEl.textContent !== primaryTitle) entry.titleEl.textContent = primaryTitle;
    if (entry.paneId === this.activePaneId && this.context
      && (this.context.paneTitle !== primaryTitle || this.context.label !== (entry.meta.label || ''))) {
      this._publishContext();
    }
    const titleTooltip = isRich && kind === 'diff' && parsedPayload?.path && parsedPayload.path !== '.'
      ? parsedPayload.path
      : '双击重命名窗格';
    if (entry.titleEl.title !== titleTooltip) entry.titleEl.title = titleTooltip;
    const rawCmd = isRich ? '' : basenameOf(entry.meta.command);
    const chipCmd = (!isRich && agentInfo?.agentType && agentIcons?.labelOf && /^(?:node|nodejs|python\d?|bun|deno|agy)$/i.test(rawCmd))
      ? agentIcons.labelOf(agentInfo.agentType)
      : rawCmd;
    const nextCmdText = chipCmd && chipCmd !== primaryTitle ? chipCmd : '';
    if (entry.cmdChip.textContent !== nextCmdText) entry.cmdChip.textContent = nextCmdText;
    const nextCmdHidden = !nextCmdText;
    if (entry.cmdChip.hidden !== nextCmdHidden) entry.cmdChip.hidden = nextCmdHidden;
    const cwdShort = basenameOf(entry.meta.cwd);
    const nextCtxText = cwdShort || '';
    if (entry.ctxEl.textContent !== nextCtxText) entry.ctxEl.textContent = nextCtxText;
    const nextCtxTitle = entry.meta.cwd || '';
    if (entry.ctxEl.title !== nextCtxTitle) entry.ctxEl.title = nextCtxTitle;
    const nextCtxHidden = !cwdShort;
    if (entry.ctxEl.hidden !== nextCtxHidden) entry.ctxEl.hidden = nextCtxHidden;
    this._syncPaneStageButtons(entry);
    if (!isRich && entry.opened && prevCwd !== entry.meta.cwd) {
      this._attachPaneLinkProvider(entry);
    }
    if (skipSpatialRefresh) return;
    this._syncChromelessState();
    if (this._isSpatialFocusMode() && !this._wingHoverFrozen && !containsStagePane(this.stageGroup, entry.paneId)) {
      this._refreshSpatialCards({ deferDuringFlip: true });
    }
  }

  _syncAgentVisuals() {
    if (this.disposed) return;
    if (this.parked || !this.visible) {
      this._dirtyAgentVisualsWhileParked = true;
      return;
    }
    this._dirtyAgentVisualsWhileParked = false;
    for (const entry of this.panes.values()) {
      if (entry.titleEl.hidden) continue; // preserve active inline rename input
      this._updatePaneMeta(entry, entry.meta, { skipSpatialRefresh: true });
    }
    this._syncChromelessState();
    this._renderMobilePaneBar();
    if (this.stageMode === 'ribbon') {
      focusRibbonPane(this.treeHost, this.activePaneId, { smooth: false });
    }
    if (!this._wingHoverFrozen) {
      this._refreshSpatialCards({ deferDuringFlip: true });
    }
  }

  _syncPaneStageButtons(entry) {
    if (!entry) return;
    const isSpatial = this._isSpatialFocusMode();
    const showUnstage = Boolean(isSpatial && this._isStageSplit() && !this._isMobileSinglePane() && containsStagePane(this.stageGroup, entry.paneId));
    if (entry.unstageBtn) entry.unstageBtn.hidden = !showUnstage;
    const isZoomed = this._isPaneFocusedStage(entry.paneId);
    entry.zoomBtn.classList.toggle('is-zoomed', isZoomed);
    const zoomKey = isZoomed ? 'unzoom' : 'zoom';
    if (entry._zoomIconKey !== zoomKey) {
      entry._zoomIconKey = zoomKey;
      entry.zoomBtn.innerHTML = PANE_ICONS[zoomKey];
    }
  }

  _syncActivePaneState() {
    for (const entry of this.panes.values()) {
      const isActive = entry.paneId === this.activePaneId;
      entry.el.classList.toggle('is-active', isActive);
      this._syncPaneStageButtons(entry);
    }
    this._syncChromelessState();
  }

  _isSpatialFocusMode(mode = this.stageMode) {
    return mode === 'cockpit' || mode === 'deck';
  }

  _stagePaneIds() {
    if (!this.stageGroup) {
      return this.activePaneId && this.panes.has(this.activePaneId) ? [this.activePaneId] : [];
    }
    const ids = [...collectStagePaneIds(this.stageGroup)].filter((id) => this.panes.has(id));
    if (ids.length) return ids;
    return this.activePaneId && this.panes.has(this.activePaneId) ? [this.activePaneId] : [];
  }

  _isStageSplit() {
    return this._isSpatialFocusMode() && this._stagePaneIds().length > 1;
  }

  get parkedStageSupported() {
    return this._parkedStageSupported;
  }

  _canDriveParkedStage({ allowConnecting = false } = {}) {
    const readyForSend = this.status === 'live' || (allowConnecting && this.serverReady && this.ws?.readyState === 1);
    return Boolean(
      this._parkedStageSupported
      && this.soloClient
      && this.sizeLease === 'owner'
      && !this._isMobile()
      && readyForSend
      && !this.parked
      && this.visible,
    );
  }

  _hasParkedPanes() {
    for (const entry of this.panes.values()) {
      if (entry.meta?.parked === true) return true;
    }
    return false;
  }

  stageSwitch(paneId = this.activePaneId, { targetPaneId = null } = {}) {
    if (!this._parkedStageSupported || !paneId || !this.panes.has(paneId)) return false;
    const validTarget = targetPaneId && targetPaneId !== paneId && this.panes.has(targetPaneId)
      ? targetPaneId
      : null;
    const sent = this._send({
      type: 'stage-switch',
      paneId,
      ...(validTarget ? { targetPaneId: validTarget } : {}),
    });
    if (sent) {
      this._pendingStageSwitch = { paneId, targetPaneId: validTarget, until: Date.now() + 2000 };
    }
    return sent;
  }

  stageJoin(paneId, { anchorPaneId = null, direction = 'horizontal', before = false } = {}) {
    if (!this._parkedStageSupported || !paneId || !this.panes.has(paneId)) return false;
    const validAnchor = anchorPaneId && anchorPaneId !== paneId && this.panes.has(anchorPaneId)
      ? anchorPaneId
      : null;
    return this._send({
      type: 'stage-join',
      paneId,
      ...(validAnchor ? { anchorPaneId: validAnchor } : {}),
      direction: direction === 'vertical' ? 'vertical' : 'horizontal',
      ...(before ? { before: true } : {}),
    });
  }

  stagePark(paneIds) {
    if (!this._parkedStageSupported) return false;
    const list = Array.isArray(paneIds)
      ? [...new Set(paneIds.filter((id) => id && this.panes.has(id)))]
      : (paneIds && this.panes.has(paneIds) ? [paneIds] : []);
    if (!list.length) return false;
    return this._send(list.length === 1
      ? { type: 'stage-park', paneId: list[0] }
      : { type: 'stage-park', paneIds: list });
  }

  evacuateOffstage(keepPaneIds) {
    if (!this._parkedStageSupported) return false;
    const keep = [...new Set((keepPaneIds || []).filter((id) => id && this.panes.has(id)))];
    if (!keep.length) return false;
    return this._send({ type: 'evacuate-offstage', keepPaneIds: keep });
  }

  resizeBackingPane(paneId, cols, rows) {
    if (!this._parkedStageSupported || !paneId || !this.panes.has(paneId)) return false;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return false;
    return this._send({ type: 'resize-backing-pane', paneId, cols, rows });
  }

  _cancelBackingResizeTimer(paneId) {
    const timer = this._backingResizeTimers.get(paneId);
    if (timer != null) {
      this.global.clearTimeout(timer);
      this._backingResizeTimers.delete(paneId);
    }
  }

  _cancelBackingResizeTimers() {
    for (const timer of this._backingResizeTimers.values()) {
      this.global.clearTimeout(timer);
    }
    this._backingResizeTimers.clear();
  }

  _scheduleBackingPaneResize(paneId, cols, rows, { immediate = false } = {}) {
    if (this.disposed || this.parked || !this.visible || this._passive || !this._parkedStageSupported || this.status !== 'live') {
      return false;
    }
    const entry = this.panes.get(paneId);
    if (!entry || entry.meta?.parked !== true) return false;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return false;
    if (entry.meta?.width === cols && entry.meta?.height === rows) {
      this._lastBackingSizeByPane.set(paneId, `${cols}:${rows}`);
      this._cancelBackingResizeTimer(paneId);
      return false;
    }
    const sig = `${cols}:${rows}`;
    if (this._lastBackingSizeByPane.get(paneId) === sig) return false;
    const dispatch = () => {
      this._backingResizeTimers.delete(paneId);
      if (this.disposed || this.parked || !this.visible || this._passive || this.status !== 'live') return false;
      const cur = this.panes.get(paneId);
      if (!cur || cur.meta?.parked !== true) return false;
      if (cur.meta?.width === cols && cur.meta?.height === rows) {
        this._lastBackingSizeByPane.set(paneId, sig);
        return false;
      }
      if (this.resizeBackingPane(paneId, cols, rows)) {
        this._lastBackingSizeByPane.set(paneId, sig);
        return true;
      }
      return false;
    };
    this._cancelBackingResizeTimer(paneId);
    if (immediate) return dispatch();
    this._backingResizeTimers.set(paneId, this.global.setTimeout(dispatch, 40));
    return true;
  }

  _cancelStageSplitSizeTimer() {
    if (this._stageSplitSizeTimer != null) {
      this.global.clearTimeout(this._stageSplitSizeTimer);
      this._stageSplitSizeTimer = null;
    }
  }

  _scheduleStageSplitPaneSizes({ immediate = false } = {}) {
    if (this.disposed || this.parked || !this.visible || !this._parkedStageSupported || !this._isStageSplit()) {
      this._cancelStageSplitSizeTimer();
      return false;
    }
    if (!this.soloClient || this.sizeLease !== 'owner' || this._isMobile() || this.status !== 'live' || this._layoutSyncPending || this._draggingDivider) {
      this._cancelStageSplitSizeTimer();
      return false;
    }
    const targets = this._measureStagePaneTargets();
    if (!targets || targets.length < 2) {
      this._cancelStageSplitSizeTimer();
      return false;
    }
    const physicalSet = new Set(this.serverStagePaneIds);
    if (!targets.every((t) => physicalSet.has(t.paneId))) {
      this._cancelStageSplitSizeTimer();
      return false;
    }
    const mismatched = targets.filter((t) => {
      const m = this.panes.get(t.paneId)?.meta;
      return m && (Math.abs((m.width || 0) - t.cols) > 1 || Math.abs((m.height || 0) - t.rows) > 1);
    });
    const sig = targets.map((t) => `${t.paneId}:${t.cols}x${t.rows}`).join(',');
    if (!mismatched.length) {
      this._lastStageSplitSizeSig = sig;
      this._cancelStageSplitSizeTimer();
      return false;
    }
    if (sig === this._lastStageSplitSizeSig) {
      this._cancelStageSplitSizeTimer();
      return false;
    }
    const dispatch = () => {
      this._stageSplitSizeTimer = null;
      if (this.disposed || this.parked || !this.visible || !this._parkedStageSupported || !this._isStageSplit()
        || !this.soloClient || this.sizeLease !== 'owner' || this._isMobile() || this.status !== 'live' || this._layoutSyncPending || this._draggingDivider) {
        return false;
      }
      const curTargets = this._measureStagePaneTargets();
      if (!curTargets || curTargets.length < 2) return false;
      const curPhysical = new Set(this.serverStagePaneIds);
      if (!curTargets.every((t) => curPhysical.has(t.paneId))) return false;
      let sentAny = false;
      // Resize each non-final sibling pane; the remaining pane absorbs the complementary span cleanly.
      const limit = Math.max(1, curTargets.length - 1);
      for (let i = 0; i < limit; i++) {
        const t = curTargets[i];
        const m = this.panes.get(t.paneId)?.meta;
        if (!m) continue;
        const deltaW = Math.abs((m.width || 0) - t.cols) > 1;
        const deltaH = Math.abs((m.height || 0) - t.rows) > 1;
        if (!deltaW && !deltaH) continue;
        if (this._send({
          type: 'resize-pane-size',
          paneId: t.paneId,
          ...(deltaW ? { cols: t.cols } : {}),
          ...(deltaH ? { rows: t.rows } : {}),
        })) {
          sentAny = true;
        }
      }
      if (sentAny) {
        this._lastStageSplitSizeSig = curTargets.map((t) => `${t.paneId}:${t.cols}x${t.rows}`).join(',');
      }
      return sentAny;
    };
    this._cancelStageSplitSizeTimer();
    if (immediate) return dispatch();
    this._stageSplitSizeTimer = this.global.setTimeout(dispatch, 40);
    return true;
  }

  _syncParkedStageMembership({ targetPaneId = null, allowConnecting = false } = {}) {
    if (!this._canDriveParkedStage({ allowConnecting }) || !this._isSpatialFocusMode() || this.panes.size <= 1) return false;
    const desiredIds = this._stagePaneIds();
    if (!desiredIds.length) return false;
    const desiredSet = new Set(desiredIds);
    const physicalIds = this.serverStagePaneIds.length
      ? this.serverStagePaneIds.filter((id) => this.panes.has(id))
      : [...this.panes.values()].filter((p) => p.meta?.parked !== true).map((p) => p.paneId);
    const physicalSet = new Set(physicalIds);
    const extraPhysical = physicalIds.filter((id) => !desiredSet.has(id));
    const missingFromStage = desiredIds.filter((id) => !physicalSet.has(id));
    if (!extraPhysical.length && !missingFromStage.length) {
      this._lastEvacuateSig = null;
      return false;
    }
    const sig = `${desiredIds.join(',')}|${physicalIds.join(',')}`;
    if (sig === this._lastEvacuateSig) return false;
    this._lastEvacuateSig = sig;
    if (desiredIds.length === 1) {
      const soloId = desiredIds[0];
      if (missingFromStage.length > 0) {
        return this.stageSwitch(soloId);
      }
      return this.evacuateOffstage([soloId]);
    }
    // Multi-pane stage group (2..K panes on @0)
    if (missingFromStage.length === 0 && extraPhysical.length > 0) {
      return this.evacuateOffstage(desiredIds);
    }
    if (missingFromStage.length === 1 && extraPhysical.length === 1 && targetPaneId && physicalSet.has(targetPaneId)) {
      return this.stageSwitch(missingFromStage[0], { targetPaneId });
    }
    let anchor = desiredIds.find((id) => physicalSet.has(id)) || null;
    if (!anchor) {
      this.stageSwitch(desiredIds[0]);
      anchor = desiredIds[0];
    } else if (extraPhysical.length > 0) {
      this.evacuateOffstage(desiredIds.filter((id) => physicalSet.has(id)));
    }
    for (const id of desiredIds) {
      if (id === anchor || physicalSet.has(id)) continue;
      this.stageJoin(id, { anchorPaneId: anchor, direction: 'horizontal' });
    }
    return true;
  }

  _joinParkedPanesForTile() {
    if (!this._canDriveParkedStage()) return false;
    const parkedIds = [...this.panes.values()]
      .filter((p) => p.meta?.parked === true)
      .map((p) => p.paneId);
    if (!parkedIds.length) return false;
    const cell = this._cellMetrics();
    const hostW = this.treeHost?.clientWidth || (this.windowCols * cell.width) || 1200;
    const hostH = this.treeHost?.clientHeight || (this.windowRows * cell.height) || 800;
    const totalCols = Math.max(this.windowCols || 80, Math.floor(hostW / Math.max(4, cell.width)));
    const totalRows = Math.max(this.windowRows || 24, Math.floor(hostH / Math.max(8, cell.height)));
    const maxReadable = Math.max(1, Math.floor(totalCols / MIN_TILE_PANE_COLS) * Math.floor(totalRows / MIN_TILE_PANE_ROWS));
    const onStage = this.serverStagePaneIds.length
      ? this.serverStagePaneIds.filter((id) => this.panes.has(id))
      : [...this.panes.values()].filter((p) => p.meta?.parked !== true).map((p) => p.paneId);
    const budget = Math.max(0, maxReadable - onStage.length);
    if (budget <= 0) return false;
    const toJoin = parkedIds.slice(0, budget);
    const anchors = onStage.length ? [...onStage] : [this.activePaneId || parkedIds[0]];
    let sent = false;
    for (let i = 0; i < toJoin.length; i++) {
      const paneId = toJoin[i];
      const anchorPaneId = anchors[i % anchors.length];
      const direction = i % 2 === 0 ? 'horizontal' : 'vertical';
      if (this.stageJoin(paneId, { anchorPaneId, direction })) {
        sent = true;
        anchors.push(paneId);
      }
    }
    return sent;
  }

  measureStageTargetGrid() {
    if (!this._hasMeasuredCellMetrics()) {
      return (Number.isInteger(this.windowCols) && this.windowCols >= 2 && Number.isInteger(this.windowRows) && this.windowRows >= 2)
        ? { cols: this.windowCols, rows: this.windowRows }
        : null;
    }
    const cell = this._cellMetrics();
    const railPx = this._effectiveRailPx();
    const stageEl = this.treeHost?.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
    const activeEntry = this.activePaneId ? this.panes.get(this.activePaneId) : null;
    let w = stageEl?.clientWidth || activeEntry?.el?.clientWidth || this.treeHost?.clientWidth || 0;
    let h = stageEl?.clientHeight || activeEntry?.el?.clientHeight || this.treeHost?.clientHeight || 0;
    if (!(w > 0 && h > 0)) {
      return (Number.isInteger(this.windowCols) && this.windowCols >= 2 && Number.isInteger(this.windowRows) && this.windowRows >= 2)
        ? { cols: this.windowCols, rows: this.windowRows }
        : null;
    }
    const cols = Math.max(2, Math.floor(Math.max(cell.width * 2, w - PANE_PAD_X) / cell.width));
    const rows = Math.max(2, Math.floor(Math.max(cell.height * 2, h - (railPx + PANE_PAD_Y)) / cell.height));
    return { cols, rows };
  }

  _canDriveTmuxZoom() {
    if (this._parkedStageSupported) return false;
    return Boolean(this.soloClient && this.sizeLease === 'owner' && !this._isMobile() && this.panes.size > 1 && !this._isStageSplit());
  }

  _canMobileDriveZoom(paneCount = this.panes.size) {
    if (!this._isMobile() || !this._multiClientLayoutSupported) return false;
    if (paneCount <= 1 || this.sizeLease !== 'owner') return false;
    if (this._parkedStageSupported) {
      const activeEntry = this.activePaneId ? this.panes.get(this.activePaneId) : null;
      if (activeEntry?.meta?.parked === true) return false;
      const physicalStageCount = this.serverStagePaneIds.length || paneCount;
      if (physicalStageCount <= 1) return false;
    }
    return Boolean(this.soloClient || this.sizeOverridden);
  }

  _isPaneFocusedStage(paneId) {
    if (!paneId) return false;
    if (this.zoomed && paneId === this.activePaneId) return true;
    if (this.panes.size > 1 && this._isSpatialFocusMode()) {
      return this.stageGroup ? containsStagePane(this.stageGroup, paneId) : paneId === this.activePaneId;
    }
    return false;
  }

  recordStageSplitIntent(direction = 'right', targetPaneId = this.activePaneId, paneId = '') {
    this._pendingStageSplit = {
      direction: ['left', 'right', 'top', 'bottom'].includes(direction) ? direction : 'right',
      targetPaneId: targetPaneId || this.activePaneId || null,
      paneId: paneId || '',
      until: Date.now() + 5000,
    };
  }

  recordStageNewPaneIntent({ mode = 'standalone', pos = null } = {}) {
    this._pendingStageNewPane = { mode, pos, sourcePaneId: this.activePaneId, until: Date.now() + 5000 };
  }

  _restartLocateFlash(el, isStillActive = () => true) {
    if (!el) return;
    if (el.classList.contains('is-locate-flash')) {
      el.classList.remove('is-locate-flash');
      const schedule = typeof this.global.requestAnimationFrame === 'function'
        ? (fn) => this.global.requestAnimationFrame(fn)
        : (fn) => this.global.setTimeout(fn, 0);
      schedule(() => {
        if (!this.disposed && el.isConnected && isStillActive()) {
          el.classList.add('is-locate-flash');
        }
      });
    } else {
      el.classList.add('is-locate-flash');
    }
  }

  flashLocatePane(paneId) {
    if (!paneId || this.disposed) return false;
    const pane = this.panes.get(paneId);
    if (!pane?.el?.isConnected) return false;
    const prior = this._locateFlashTimers.get(paneId);
    if (prior != null) this.global.clearTimeout(prior);
    const timer = this.global.setTimeout(() => {
      pane.el.classList.remove('is-locate-flash');
      this._locateFlashTimers.delete(paneId);
    }, 520);
    this._locateFlashTimers.set(paneId, timer);
    this._restartLocateFlash(pane.el, () => this._locateFlashTimers.get(paneId) === timer);
    return true;
  }

  _requestAddPane({ mode = 'standalone', pos = null, kind = 'terminal' } = {}) {
    this._pendingStageSplit = null;
    this.recordStageNewPaneIntent({ mode, pos });
    const intent = this._pendingStageNewPane;
    const request = this.onAction('add-pane', {
      paneId: this.activePaneId,
      kind,
      ...(this._parkedStageSupported ? { mode } : {}),
      ...(pos ? { pos } : {}),
    });
    if (request?.then) {
      // The REST response and the window layout can arrive in either order.
      this._pendingStageNewPane = null;
      request.then((result) => {
        if (result?.id && !this.disposed) {
          intent.until = Date.now() + 5000;
          this._confirmStageNewPane(result.id, intent);
        }
      }, () => {});
    }
    return request;
  }

  async _requestCloseCollapsedPane(paneId) {
    if (this.disposed || !paneId || !this.panes.has(paneId) || this._confirmingClosePane) return false;
    const entry = this.panes.get(paneId);
    const rawTitle = String(entry?.titleEl?.textContent || entry?.meta?.title || entry?.meta?.command || paneId).trim();
    const label = '#' + ((entry?.meta?.index ?? 0) + 1) + (rawTitle ? (' ' + rawTitle) : '');
    const isLast = this.panes.size <= 1;
    if (typeof this.global.showConfirm === 'function') {
      this._confirmingClosePane = true;
      let ok = false;
      try {
        ok = await this.global.showConfirm({
          title: isLast ? '关闭窗口' : '关闭窗格',
          message: isLast ? (label + ' 是当前窗口最后一个窗格') : label,
          confirmText: '关闭',
          cancelText: '取消',
          danger: true,
        });
      } finally {
        this._confirmingClosePane = false;
      }
      if (!ok) {
        if (!this.disposed && this.stageMode !== 'workplane') this.focus();
        return false;
      }
      if (this.disposed || !this.panes.has(paneId)) return false;
    }
    this.onAction(this.panes.size <= 1 ? 'close-window' : 'close-pane', { paneId });
    return true;
  }

  _takeStageNewPaneIntents(addedIds) {
    const now = Date.now();
    const intents = new Map();
    for (const [paneId, intent] of this._confirmedStageNewPanes) {
      if (now > intent.until) this._confirmedStageNewPanes.delete(paneId);
      else if (addedIds.includes(paneId)) {
        intents.set(paneId, intent);
        this._confirmedStageNewPanes.delete(paneId);
      }
    }
    const pending = this._pendingStageNewPane;
    if (pending && now <= pending.until && addedIds.length) {
      const paneId = addedIds.at(-1);
      if (!intents.has(paneId)) intents.set(paneId, pending);
    }
    if (pending && (addedIds.length || now > pending.until)) this._pendingStageNewPane = null;
    return intents;
  }

  _placeNewStagePane(paneId, { mode, pos, sourcePaneId }, standalone) {
    if (mode === 'workplane' && Number.isFinite(pos?.x) && Number.isFinite(pos?.y)) {
      this.workplaneState.positions.set(paneId, { x: pos.x, y: pos.y });
    }
    if (!standalone) return false;
    const groupFocus = containsStagePane(this.stageGroup, this.activePaneId) ? this.activePaneId : sourcePaneId;
    this._syncActiveStageGroupEntry({ activePaneId: groupFocus });
    this.stageGroups = removePaneFromStageGroups(this.stageGroups, paneId);
    this.activeStageGroupId = null;
    this.stageGroup = createStageGroup(paneId);
    this._tmuxDrivenStage = false;
    this._lastAutoRezoomAt = 0;
    return this._restoreTileLayoutIfNeeded();
  }

  _confirmStageNewPane(paneId, intent) {
    if (!this.panes.has(paneId)) {
      this._confirmedStageNewPanes.set(paneId, intent);
      return;
    }
    const standalone = intent.mode === 'standalone';
    if (standalone && !this._isSpatialFocusMode()) return;
    const restoringTile = this._placeNewStagePane(paneId, intent, standalone);
    this._focusNewStagePane(paneId);
    if (standalone && this._parkedStageSupported && this._canDriveParkedStage()) {
      const entry = this.panes.get(paneId);
      if (entry?.meta?.parked === true || this.serverStagePaneIds.length > 1) {
        this.stageSwitch(paneId);
      }
    } else if (standalone && !this.parked && this.visible && this._canDriveTmuxZoom()) {
      this.zoomed = this.layoutZoomed = true;
      this._zoomNewStagePane(paneId, restoringTile);
    } else if (!standalone) {
      this._selectNewOverviewPane(paneId);
    }
    this._renderTree({ animate: true });
    this._syncActivePaneState();
    this._renderMobilePaneBar();
    this._publishContext();
    this._syncInputGates();
    this._reportPaneFocus();
    this._notifyStageView({ persist: standalone });
    this.fit();
  }

  _focusNewStagePane(paneId) {
    this.activePaneId = paneId;
    if (!this.soloClient || this._isMobile()) this._localActivePaneId = paneId;
  }

  _selectNewOverviewPane(paneId) {
    this._pendingStageNewSelect = null;
    if (this._serverActivePaneId === paneId || !(this.soloClient || this.sizeLease === 'owner') || this.status !== 'live') return;
    this._pendingStageNewSelect = { paneId, until: Date.now() + 2000 };
    this._send({ type: 'select-pane', paneId });
  }

  _zoomNewStagePane(paneId, restoringTile) {
    const target = {
      value: true, paneId, preserveFocus: true, until: Date.now() + 2000,
      restoreLayout: restoringTile ? this.layoutString : null,
    };
    this._pendingZoomTarget = target;
    if (restoringTile) {
      // The server handles restore and zoom concurrently. Wait for the restored layout,
      // with a fallback for restores that leave the layout unchanged.
      this.global.setTimeout(() => this._zoomAddedPaneAfterRestore(target), 1000);
    } else {
      this.zoomPane(paneId, true);
    }
  }

  _zoomAddedPaneAfterRestore(target) {
    if (this.disposed || this._pendingZoomTarget !== target || target.restoreLayout == null) return;
    target.restoreLayout = null;
    if (this.activePaneId !== target.paneId || this.parked || !this.visible || this.status !== 'live' || !this._canDriveTmuxZoom()) return;
    target.until = Date.now() + 2000;
    this.zoomPane(target.paneId, true);
  }

  _handlePaneSummaryMessage(message) {
    const raw = message?.summaries;
    if (!raw || typeof raw !== 'object') return;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item?.paneId) continue;
        this._paneSummaries.set(item.paneId, {
          text: item.text ?? (Array.isArray(item.lines) ? item.lines.join('\n') : ''),
          kindHint: item.kindHint || (item.errorHint ? 'error' : 'output'),
          url: item.url || (Array.isArray(item.urls) ? item.urls[0] || null : null),
          updatedAt: item.updatedAt || Date.now(),
        });
      }
    } else {
      for (const [paneId, item] of Object.entries(raw)) {
        if (!paneId || !item || typeof item !== 'object') continue;
        this._paneSummaries.set(paneId, {
          text: item.text ?? '',
          kindHint: item.kindHint || 'output',
          url: item.url || null,
          updatedAt: item.updatedAt || Date.now(),
        });
      }
    }
    if (!this._wingHoverFrozen) {
      this._refreshSpatialCards({ deferDuringFlip: true });
    }
  }

  _resolveStageTeam(stageIds) {
    const dock = this.global?.AnymuxTeamDock;
    if (!dock) return null;
    const stageSet = new Set(stageIds);
    const workers = [];
    const seenWorkers = new Set();
    const gates = [];
    const seenGates = new Set();
    for (const pid of stageIds) {
      const snap = dock.getSnapshotForPane?.(pid);
      for (const w of (snap?.workers || [])) {
        if (!w || seenWorkers.has(w.id)) continue;
        if (w.pane_id && stageSet.has(w.pane_id)) continue;
        seenWorkers.add(w.id);
        workers.push(w);
      }
      for (const g of (snap?.gates || [])) {
        if (!g) continue;
        const gKey = g.id || (g.worker_id + ':' + (g.message || ''));
        if (seenGates.has(gKey)) continue;
        seenGates.add(gKey);
        gates.push(g);
      }
    }
    return {
      teamWorkers: workers,
      pendingGates: gates,
      onTeamAction: (action, payload) => dock.performAction?.(action, payload),
    };
  }

  _getActiveTeamSnapshot() {
    const dock = this.global?.AnymuxTeamDock;
    if (!dock) return { workers: [], gates: [], dock: null };
    const snap = dock.getSnapshot?.() || {};
    const workers = (snap.workers || []).filter((w) => w && !w.settled_at && w.state !== 'stopped');
    const gates = (snap.gates || []).filter(Boolean);
    return { workers, gates, dock };
  }

  _findActiveWorkerByPaneId(paneId) {
    if (!paneId) return null;
    const { workers } = this._getActiveTeamSnapshot();
    return workers.find((w) => w.pane_id === paneId) || null;
  }

  _breakJoinedWorkers(paneIds) {
    if (!Array.isArray(paneIds) || !paneIds.length) return;
    const { workers, dock } = this._getActiveTeamSnapshot();
    if (!dock?.performAction) return;
    const targetSet = new Set(paneIds);
    for (const worker of workers) {
      if (worker.pane_id && targetSet.has(worker.pane_id)) {
        dock.performAction('break', { worker });
      }
    }
  }

  _syncActiveStageGroupEntry({ activePaneId = this.activePaneId } = {}) {
    if (!this.stageGroup || countStagePanes(this.stageGroup) < 2) {
      if (this.activeStageGroupId) {
        this.stageGroups = dissolveStageGroupById(this.stageGroups, this.activeStageGroupId);
        this.activeStageGroupId = null;
      }
      return;
    }
    const res = upsertStageGroup(this.stageGroups, {
      id: this.activeStageGroupId,
      root: this.stageGroup,
      activePaneId,
    });
    this.stageGroups = res.groups;
    this.activeStageGroupId = res.activeGroupId;
  }

  _recordPaneFocusTime(paneId, { stamp = null } = {}) {
    if (!paneId || this.disposed) return 0;
    const nextStamp = Number.isFinite(Number(stamp)) && Number(stamp) > 0
      ? Number(stamp)
      : (this._focusClock = Math.max(Date.now(), (this._focusClock || 0) + 1));
    this._paneLastFocusedAt.set(paneId, nextStamp);
    return nextStamp;
  }

  _cancelWingSettleTimer() {
    if (this._wingSettleTimer != null) {
      this.global.clearTimeout(this._wingSettleTimer);
      this._wingSettleTimer = null;
    }
  }

  _scheduleWingOrderSettle(waitMs) {
    this._cancelWingSettleTimer();
    const delay = Number(waitMs);
    if (this.disposed || !(delay > 0) || this.parked || !this.visible || this._wingHoverFrozen) return false;
    this._wingSettleTimer = this.global.setTimeout(() => {
      this._wingSettleTimer = null;
      if (!this.disposed && !this.parked && this.visible && !this._wingHoverFrozen) {
        this._refreshSpatialCards({ deferDuringFlip: true });
      }
    }, Math.min(delay, 10000));
    return true;
  }

  _buildSpatialRenderOpts({ targetEntry, getStatus, immediateOrder = false }) {
    const stageGroup = this.stageGroup && [...collectStagePaneIds(this.stageGroup)].some((id) => this.panes.has(id))
      ? this.stageGroup
      : createStageGroup(targetEntry.paneId);
    const stageIds = [...collectStagePaneIds(stageGroup)].filter((id) => this.panes.has(id));
    const stageIdSet = new Set(stageIds);
    const entriesByPaneId = new Map();
    const cardModels = new Map();
    const now = Date.now();
    const { workers: activeWorkers, gates: activeGates, dock } = this._getActiveTeamSnapshot();
    const workersByParent = new Map();
    const workersByPaneId = new Map();
    for (const w of activeWorkers) {
      if (w.parent_pane_id) {
        const list = workersByParent.get(w.parent_pane_id) || [];
        list.push(w);
        workersByParent.set(w.parent_pane_id, list);
      }
      if (w.pane_id && this.panes.has(w.pane_id)) workersByPaneId.set(w.pane_id, w);
    }

    const cwdNames = [...this.panes.values()].map((entry) => basenameOf(entry.meta?.cwd || '')).filter(Boolean);
    const branchNames = [...this.panes.values()].map((entry) => {
      const info = this.global?.Blocks?._paneGit?.get?.(entry.paneId) || null;
      const repo = Array.isArray(info) ? info[0] : (Array.isArray(info?.repos) ? info.repos[0] : info);
      return info?.branch || repo?.branch || entry.meta?.branch || '';
    }).filter(Boolean);
    const sharedCwd = cwdNames.length >= 2 && new Set(cwdNames).size === 1 ? cwdNames[0] : '';
    const sharedBranch = branchNames.length >= 2 && new Set(branchNames).size === 1 ? branchNames[0] : '';
    const windowContext = { sharedCwd, sharedBranch };
    const ports = this.global?.__anymuxStatus?.ports || null;
    for (const entry of this.panes.values()) {
      entriesByPaneId.set(entry.paneId, entry);
      const { agentInfo } = this._resolvePaneAgentVisual(entry);
      const gitInfo = this.global?.Blocks?._paneGit?.get?.(entry.paneId) || null;
      const model = buildPaneCardModel(entry, {
        global: this.global,
        serverId: this.target.serverId,
        status: getStatus(entry),
        agentInfo,
        serverSummary: this._paneSummaries.get(entry.paneId) || null,
        gitInfo,
        ports,
        teamWorker: workersByPaneId.get(entry.paneId) || null,
        windowContext,
        lastFocusedAt: this._paneLastFocusedAt.get(entry.paneId) || 0,
        now,
      });
      cardModels.set(entry.paneId, model);
    }

    const teamInfo = this._resolveStageTeam(stageIds);
    const activeWorkerPaneIds = new Set((teamInfo?.teamWorkers || []).map((w) => w?.pane_id).filter(Boolean));
    const useDeck = this.stageMode === 'deck' || this._autoSqueezedToDeck;
    const hasBackgroundPanes = this.panes.size > stageIdSet.size;
    const includeStageInWing = !useDeck && (hasBackgroundPanes || (teamInfo?.teamWorkers?.length || 0) > 0);
    const claimed = includeStageInWing ? new Set() : new Set(stageIds);
    const rawItems = [];

    if (includeStageInWing && stageIds.length >= 2) {
      const activeGroupEntry = this.activeStageGroupId
        ? this.stageGroups.find((g) => g.id === this.activeStageGroupId)
        : null;
      stageIds.forEach((id) => claimed.add(id));
      const groupModel = buildPaneGroupCardModel({
        groupId: activeGroupEntry?.id || 'stage-active',
        root: stageGroup,
        isImplicit: false,
        entriesByPaneId,
        cardModelsByPaneId: cardModels,
        workersByParent: new Map(),
        workersByPaneId,
        gates: activeGates,
        resolveWorkerStatus: (w) => this.global?.AnymuxTeamModel?.normalizeWorkerStatus?.(w),
        paneLastFocusedAt: this._paneLastFocusedAt,
      });
      rawItems.push({
        kind: 'group',
        orderKey: groupModel.orderKey,
        minIndex: groupModel.minIndex,
        lastFocusedAt: groupModel.lastFocusedAt || 0,
        groupModel,
        isActive: true,
        activePaneId: targetEntry.paneId,
        canDissolveActive: Boolean(activeGroupEntry),
        stageGroup: serializeStageGroup(stageGroup),
        paneIds: stageIds,
        dragGroupId: activeGroupEntry?.id || null,
      });
    }

    for (const g of this.stageGroups) {
      if (!g || g.id === this.activeStageGroupId) continue;
      const validIds = [...collectStagePaneIds(g.root)].filter((id) => this.panes.has(id) && !claimed.has(id));
      if (validIds.length < 2) continue;
      const validSet = new Set(validIds);
      const prunedRoot = pruneStageGroup(g.root, validSet, validIds[0]);
      if (!prunedRoot || countStagePanes(prunedRoot) < 2) continue;
      validIds.forEach((id) => claimed.add(id));
      const groupModel = buildPaneGroupCardModel({
        groupId: g.id,
        root: prunedRoot,
        isImplicit: false,
        entriesByPaneId,
        cardModelsByPaneId: cardModels,
        workersByParent,
        workersByPaneId,
        gates: activeGates,
        resolveWorkerStatus: (w) => this.global?.AnymuxTeamModel?.normalizeWorkerStatus?.(w),
        paneLastFocusedAt: this._paneLastFocusedAt,
      });
      rawItems.push({
        kind: 'group',
        orderKey: groupModel.orderKey,
        minIndex: groupModel.minIndex,
        lastFocusedAt: groupModel.lastFocusedAt || 0,
        groupModel,
        stageGroup: serializeStageGroup(prunedRoot),
        paneIds: validIds,
        dragGroupId: g.id,
      });
    }

    for (const entry of this.panes.values()) {
      if (claimed.has(entry.paneId) || activeWorkerPaneIds.has(entry.paneId)) continue;
      const isStagePane = stageIdSet.has(entry.paneId);
      const bgSubs = !isStagePane
        ? (workersByParent.get(entry.paneId) || []).filter((w) => !w.pane_id || !this.panes.has(w.pane_id))
        : [];
      if (bgSubs.length > 0) {
        claimed.add(entry.paneId);
        const groupModel = buildPaneGroupCardModel({
          groupId: 'team:' + entry.paneId,
          root: createStageGroup(entry.paneId),
          isImplicit: true,
          entriesByPaneId,
          cardModelsByPaneId: cardModels,
          workersByParent,
          workersByPaneId,
          gates: activeGates,
          resolveWorkerStatus: (w) => this.global?.AnymuxTeamModel?.normalizeWorkerStatus?.(w),
          paneLastFocusedAt: this._paneLastFocusedAt,
        });
        rawItems.push({
          kind: 'group',
          orderKey: groupModel.orderKey,
          minIndex: groupModel.minIndex,
          lastFocusedAt: groupModel.lastFocusedAt || 0,
          groupModel,
          stageGroup: null,
          paneIds: [entry.paneId],
          dragGroupId: null,
        });
        continue;
      }
      const cardModel = cardModels.get(entry.paneId);
      rawItems.push({
        kind: 'pane',
        orderKey: 'pane:' + entry.paneId,
        minIndex: entry.meta?.index ?? 0,
        lastFocusedAt: cardModel?.lastFocusedAt || 0,
        paneId: entry.paneId,
        entry,
        cardModel,
        isActive: isStagePane,
      });
    }

    const wingItems = this._wingOrderCtrl.sort(
      rawItems,
      (item) => (item.kind === 'group' ? item.groupModel.status : (item.cardModel?.status || getStatus(item.entry))),
      now,
      { immediate: Boolean(immediateOrder) },
    );
    const wingSettleWait = this._wingOrderCtrl.nextSettleIn?.(now) || 0;
    if (wingSettleWait > 0 && !this.parked && this.visible && !this._wingHoverFrozen) {
      this._scheduleWingOrderSettle(wingSettleWait + 16);
    } else {
      this._cancelWingSettleTimer();
    }
    const bgEntries = [...this.panes.values()].filter((e) => !stageIdSet.has(e.paneId));

    return {
      doc: this.global.document,
      host: this.treeHost,
      activeEntry: targetEntry,
      bgEntries,
      wingItems,
      cockpitLayout: this.cockpitLayout,
      edgeOpen: this._edgeDrawerOpen,
      viewportWidth: this.treeHost?.clientWidth || 0,
      stageNode: stageGroup,
      renderStageNode: (node) => this._renderStageNode(node),
      getStatus: (entry) => cardModels.get(entry.paneId)?.status || getStatus(entry),
      getCardModel: (entry) => cardModels.get(entry.paneId),
      gitInfo: (paneId) => this.global?.Blocks?._paneGit?.get?.(paneId) || null,
      ports,
      windowContext,
      onAddPane: (opts) => this._requestAddPane(opts),
      onSelect: (paneId) => { this.selectPane(paneId); },
      onSelectGroup: (groupId) => { this.selectStageGroup(groupId); },
      onSelectGroupMember: (groupId, member) => {
        if (!member) return this.selectStageGroup(groupId);
        if (member.kind === 'subagent' && member.worker) {
          return this.selectStageGroup(groupId, {
            worker: member.worker,
            focusPaneId: member.isJoined ? member.paneId : null,
          });
        }
        return this.selectStageGroup(groupId, { focusPaneId: member.paneId });
      },
      onDissolveGroup: (groupId) => { this.dissolveStageGroup(groupId); },
      onSplitIn: (paneId, direction) => this.splitPaneIntoStage(paneId, direction),
      onDropOnStage: (sourcePaneId, targetPaneId, zone) => this.handleStageDrop({ sourcePaneId, targetPaneId, zone }),
      onOpenUrl: (url) => this._openCardUrl(url),
      onClosePane: (paneId) => this._requestCloseCollapsedPane(paneId),
      dragContext: {
        serverId: this.target.serverId,
        sessionId: this.target.sessionId,
        windowId: this.target.windowId,
        sourcePaneCount: this.panes.size,
        canMovePane: this.panes.size >= 1 && this._isPaneInputAllowed(targetEntry?.paneId),
      },
      onHoverFreezeChange: (frozen) => {
        const nextFrozen = Boolean(frozen);
        const wasFrozen = Boolean(this._wingHoverFrozen);
        this._wingHoverFrozen = nextFrozen;
        if (nextFrozen) {
          this._cancelWingSettleTimer();
          this._wingOrderCtrl.freeze();
        } else {
          this._wingOrderCtrl.unfreeze();
          if (wasFrozen) this._refreshSpatialCards({ deferDuringFlip: true });
        }
      },
      onEdgeOpenChange: (open) => {
        this._edgeDrawerOpen = open;
        if (this.nativeTerminal) this._scheduleNativeGeometry();
      },
      onTeamAction: (action, payload) => dock?.performAction?.(action, payload),
      ...(teamInfo || {}),
    };
  }

  _openCardUrl(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    try {
      this.global.open?.(url, '_blank', 'noopener,noreferrer');
      return true;
    } catch {
      return false;
    }
  }

  _beginWingPointerGuard() {
    if (this.disposed || !this.global) return;
    if (this._wingPointerReleaseTimer != null) {
      this.global.clearTimeout(this._wingPointerReleaseTimer);
      this._wingPointerReleaseTimer = null;
    }
    if (this._wingPointerSafetyTimer != null) {
      this.global.clearTimeout(this._wingPointerSafetyTimer);
      this._wingPointerSafetyTimer = null;
    }
    if (typeof this._wingPointerCleanup === 'function') {
      this._wingPointerCleanup();
      this._wingPointerCleanup = null;
    }
    this._wingPointerActive = true;
    const g = this.global;
    let ended = false;
    const endEvents = ['pointerup', 'pointercancel', 'dragend', 'blur'];
    const detach = () => {
      for (const type of endEvents) {
        g.removeEventListener?.(type, onEnd, true);
      }
      if (this._wingPointerCleanup === detach) this._wingPointerCleanup = null;
    };
    const onEnd = () => {
      if (ended) return;
      ended = true;
      detach();
      // Keep wing DOM intact through browser click dispatch (~80ms) after pointerup/dragend.
      this._wingPointerReleaseTimer = g.setTimeout(() => {
        this._clearWingPointerGuard({ flush: true });
      }, 80);
    };
    this._wingPointerCleanup = detach;
    for (const type of endEvents) {
      g.addEventListener?.(type, onEnd, true);
    }
    this._wingPointerSafetyTimer = g.setTimeout(() => {
      this._clearWingPointerGuard({ flush: true });
    }, 2500);
  }

  _clearWingPointerGuard({ flush = false } = {}) {
    if (this._wingPointerReleaseTimer != null) {
      this.global.clearTimeout(this._wingPointerReleaseTimer);
      this._wingPointerReleaseTimer = null;
    }
    if (this._wingPointerSafetyTimer != null) {
      this.global.clearTimeout(this._wingPointerSafetyTimer);
      this._wingPointerSafetyTimer = null;
    }
    if (typeof this._wingPointerCleanup === 'function') {
      this._wingPointerCleanup();
      this._wingPointerCleanup = null;
    }
    this._wingPointerActive = false;
    const pending = this._deferredCardRefreshPending;
    this._deferredCardRefreshPending = false;
    if (flush && pending && !this.disposed) {
      this._refreshSpatialCards({ deferDuringFlip: true });
    }
  }

  _refreshSpatialCards({ deferDuringFlip = false, immediateOrder = false } = {}) {
    if (this.disposed || this._isMobileSinglePane() || this.panes.size <= 1) return false;
    if (!this._isSpatialFocusMode() && !(this.soloClient && this.zoomed)) return false;
    if (this.parked || !this.visible) {
      this._dirtySpatialCardsWhileParked = true;
      return false;
    }
    if (this._wingPointerActive) {
      this._deferredCardRefreshPending = true;
      return false;
    }
    if (deferDuringFlip && this._spatialFlipUntil > Date.now()) {
      if (this._deferredCardRefreshTimer == null) {
        const waitMs = Math.max(16, this._spatialFlipUntil - Date.now() + 16);
        this._deferredCardRefreshTimer = this.global.setTimeout(() => {
          this._deferredCardRefreshTimer = null;
          if (!this.disposed) this._refreshSpatialCards({ deferDuringFlip: false, immediateOrder });
        }, waitMs);
      }
      return false;
    }
    if (this._deferredCardRefreshTimer != null) {
      this.global.clearTimeout(this._deferredCardRefreshTimer);
      this._deferredCardRefreshTimer = null;
    }
    for (const [paneId, timer] of this._locateFlashTimers.entries()) {
      this.global.clearTimeout(timer);
      this.panes.get(paneId)?.el?.classList?.remove('is-locate-flash');
    }
    this._locateFlashTimers.clear();
    this._dirtySpatialCardsWhileParked = false;
    const activeEntry = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    if (!activeEntry) return false;
    const getStatus = (entry) => resolvePaneStatus(this.global, this.target.serverId, entry.paneId, entry.meta);
    const opts = this._buildSpatialRenderOpts({ targetEntry: activeEntry, getStatus, immediateOrder });
    const useDeck = this.stageMode === 'deck' || this._autoSqueezedToDeck;
    if (useDeck) return refreshDeckBackCards(this.treeHost, opts);
    return refreshWingContainer(this.treeHost, opts);
  }

  _measureStagePaneTargets() {
    if (!this._isStageSplit() || !this._hasMeasuredCellMetrics()) return null;
    const stageIds = this._stagePaneIds();
    if (stageIds.length < 2) return null;
    const cell = this._cellMetrics();
    const win = this.global;
    const railPx = this._effectiveRailPx();
    const targets = [];
    for (const paneId of stageIds) {
      const entry = this.panes.get(paneId);
      if (!entry) continue;
      const isRich = Boolean(entry.isRich);
      let bodyW = entry.body?.clientWidth || 0;
      let bodyH = entry.body?.clientHeight || 0;
      let padX = isRich ? 0 : PANE_PAD_X;
      let padY = isRich ? 0 : PANE_PAD_Y;
      if (bodyW > 0 && bodyH > 0) {
        if (!isRich && typeof win?.getComputedStyle === 'function') {
          const bcs = win.getComputedStyle(entry.body);
          const mx = (parseFloat(bcs?.paddingLeft) || 0) + (parseFloat(bcs?.paddingRight) || 0);
          const my = (parseFloat(bcs?.paddingTop) || 0) + (parseFloat(bcs?.paddingBottom) || 0);
          if (mx > 0) padX = Math.max(padX, Math.ceil(mx));
          if (my > 0) padY = Math.max(padY, Math.ceil(my));
        }
      } else if (entry.el?.clientWidth > 0 && entry.el?.clientHeight > 0) {
        bodyW = entry.el.clientWidth;
        bodyH = Math.max(cell.height * 2, entry.el.clientHeight - railPx);
      } else {
        return null;
      }
      const usableW = Math.max(cell.width * 2, bodyW - padX);
      const usableH = Math.max(cell.height * 2, bodyH - padY);
      targets.push({
        paneId,
        cols: Math.max(2, Math.floor(usableW / cell.width)),
        rows: Math.max(2, Math.floor(usableH / cell.height)),
      });
    }
    return targets.length >= 2 ? targets : null;
  }

  _cancelStageLayoutTimer() {
    if (this._stageLayoutTimer != null) {
      this.global.clearTimeout(this._stageLayoutTimer);
      this._stageLayoutTimer = null;
    }
  }

  _scheduleStageLayoutSync({ immediate = false } = {}) {
    if (this._parkedStageSupported) {
      this._cancelStageLayoutTimer();
      return false;
    }
    if (this.disposed || this.parked || !this.visible || !this._isStageSplit() || !this._stageLayoutSupported) {
      this._cancelStageLayoutTimer();
      return false;
    }
    if (!this.soloClient || this.sizeLease !== 'owner' || this._isMobile() || this.status !== 'live' || this._layoutSyncPending || this._draggingDivider) {
      this._cancelStageLayoutTimer();
      return false;
    }
    const targets = this._measureStagePaneTargets();
    if (!targets) {
      this._cancelStageLayoutTimer();
      return false;
    }
    const allMatch = !this.zoomed && targets.every((t) => {
      const m = this.panes.get(t.paneId)?.meta;
      return m && m.width === t.cols && m.height === t.rows;
    });
    const sig = targets.map(t => `${t.paneId}:${t.cols}x${t.rows}`).join(',');
    if (allMatch) {
      this._stageLayoutOverrideActive = true;
      this.lastRequestedStageSize = sig;
      this._cancelStageLayoutTimer();
      return false;
    }
    if (sig === this.lastRequestedStageSize && this._stageLayoutOverrideActive) {
      this._cancelStageLayoutTimer();
      return false;
    }
    const cell = this._cellMetrics();
    const envKey = this._fitEnvelopeKey(cell) + '|stage:' + stageGroupTopologyKey(this.stageGroup);
    if (envKey !== this._resizeHistoryEnv) {
      this._resizeHistoryEnv = envKey;
      this._resizeHistory.clear();
    }
    if (this._resizeHistory.has('stage:' + sig) || this._resizeHistory.size >= 4) {
      this._cancelStageLayoutTimer();
      return false;
    }

    const dispatch = () => {
      this._stageLayoutTimer = null;
      if (this.disposed || this.parked || !this.visible || this.status !== 'live' || this.sizeLease !== 'owner' || !this._isStageSplit() || !this._stageLayoutSupported || this._layoutSyncPending || this._draggingDivider) {
        return false;
      }
      if (!this._stageLayoutOverrideActive) {
        this._savedTileEnv = {
          env: this._stageViewportEnv(cell),
          cols: this.windowCols,
          rows: this.windowRows,
        };
      }
      const payload = {
        type: 'sync-stage-panes',
        panes: targets,
        ...(this.activePaneId ? { activePaneId: this.activePaneId } : {}),
      };
      if (this._send(payload)) {
        this._stageLayoutOverrideActive = true;
        this.lastRequestedStageSize = sig;
        this._resizeHistory.add('stage:' + sig);
        this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
        this.zoomed = false;
        return true;
      }
      return false;
    };

    this._cancelStageLayoutTimer();
    if (immediate) return dispatch();
    this._stageLayoutTimer = this.global.setTimeout(dispatch, 40);
    return true;
  }

  _stageViewportEnv(cell = this._cellMetrics()) {
    const w = this.treeHost?.clientWidth || 0;
    const h = this.treeHost?.clientHeight || 0;
    return `${w}x${h}|${cell.width.toFixed(2)}x${cell.height.toFixed(2)}|${this.fontSize}|${this._isMobile() ? 'm' : 'd'}`;
  }

  _restoreTileLayoutIfNeeded({ targetZoomed = false } = {}) {
    this._cancelStageLayoutTimer();
    this.lastRequestedStageSize = null;
    if (this._parkedStageSupported) {
      this._stageLayoutOverrideActive = false;
      return false;
    }
    if (!this._stageLayoutOverrideActive) return false;
    this._stageLayoutOverrideActive = false;
    if (!this._stageLayoutSupported || !this.soloClient || this.sizeLease !== 'owner' || this._isMobile() || this.status !== 'live') {
      return false;
    }
    let restoreTile = null;
    if (this._hasMeasuredCellMetrics()) {
      const cell = this._cellMetrics();
      const env = this._stageViewportEnv(cell);
      if (!targetZoomed && this._savedTileEnv && this._savedTileEnv.env === env && this._savedTileEnv.cols >= 2 && this._savedTileEnv.rows >= 2) {
        restoreTile = { cols: this._savedTileEnv.cols, rows: this._savedTileEnv.rows };
      } else {
        const wasZoomed = this.zoomed;
        this.zoomed = targetZoomed;
        const grid = this._measureWindowGrid();
        this.zoomed = wasZoomed;
        if (grid.cols >= 2 && grid.rows >= 2) restoreTile = grid;
      }
    }
    this._savedTileEnv = null;
    this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
    this.zoomed = false;
    return this._send({
      type: 'sync-stage-panes',
      panes: null,
      ...(restoreTile ? { restoreTile } : {}),
    });
  }

  _syncMobileZoom() {
    if (this.disposed || this.parked || !this.visible || this._passive || this.status !== 'live') return false;
    if (!this._canMobileDriveZoom() || this.zoomed) return false;
    const paneId = this.activePaneId;
    if (!paneId || !this.panes.has(paneId)) return false;
    this.zoomed = true;
    this._pendingZoomTarget = { value: true, paneId, preserveFocus: true, until: Date.now() + 2000 };
    this._syncActivePaneState();
    this._reportPaneFocus();
    this.zoomPane(paneId, true);
    return true;
  }

  _syncStageZoom() {
    if (this._parkedStageSupported) return false;
    if (!this.soloClient || this.sizeLease !== 'owner' || this._isMobile()) return false;
    if (!this._isSpatialFocusMode()) {
      if (this._stageLayoutOverrideActive && this._restoreTileLayoutIfNeeded()) {
        return true;
      }
      if (this.zoomed) {
        this.zoomed = false;
        if (this.status === 'live') {
          this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
          this.zoomPane(this.activePaneId, false);
          return true;
        }
      }
      return false;
    }
    const wantZoom = this._canDriveTmuxZoom();
    if (wantZoom && !this.zoomed) {
      if (this._stageLayoutOverrideActive) this._restoreTileLayoutIfNeeded({ targetZoomed: true });
      this._stageLayoutOverrideActive = false;
      this.zoomed = true;
      if (this.status === 'live') {
        this._pendingZoomTarget = { value: true, paneId: this.activePaneId, preserveFocus: true, until: Date.now() + 2000 };
        this.zoomPane(this.activePaneId, true);
        return true;
      }
      return false;
    } else if (!wantZoom && this.zoomed) {
      this.zoomed = false;
      if (this.status === 'live') {
        this._pendingZoomTarget = { value: false, until: Date.now() + 2000 };
        if (!(this._isStageSplit() && this._stageLayoutSupported && this._measureStagePaneTargets())) {
          this.zoomPane(this.activePaneId, false);
          return true;
        }
      }
    }
    return false;
  }

  splitPaneIntoStage(paneId, placement = 'right', targetPaneId = this.activePaneId) {
    if (this.disposed || !paneId || !this.panes.has(paneId)) return false;
    this._hasSavedStageView = true;
    this._tmuxDrivenStage = false;
    if (!this._isSpatialFocusMode()) {
      this._prevNonZoomMode = this.stageMode;
      this.stageMode = 'cockpit';
      const savedForActive = this.activePaneId ? findStageGroupByPane(this.stageGroups, this.activePaneId) : null;
      if (savedForActive && savedForActive.id !== findStageGroupByPane(this.stageGroups, paneId)?.id) {
        this.activeStageGroupId = savedForActive.id;
        this.stageGroup = savedForActive.root;
      } else if (this.activePaneId) {
        this.activeStageGroupId = null;
        this.stageGroup = createStageGroup(this.activePaneId);
      }
    }
    const otherGroup = findStageGroupByPane(this.stageGroups, paneId);
    if (otherGroup && otherGroup.id !== this.activeStageGroupId) {
      this.stageGroups = removePaneFromStageGroups(this.stageGroups, paneId);
    }
    const anchor = (targetPaneId && this.panes.has(targetPaneId) && containsStagePane(this.stageGroup, targetPaneId))
      ? targetPaneId
      : (this._stagePaneIds()[0] || this.activePaneId || paneId);
    const dir = ['left', 'right', 'top', 'bottom'].includes(placement) ? placement : 'right';
    this.stageGroup = insertPaneIntoStageGroup(this.stageGroup, anchor, paneId, dir);
    this.activePaneId = paneId;
    this._recordPaneFocusTime(paneId);
    if (this._isMobile() || !this.soloClient) this._localActivePaneId = paneId;
    this._syncActiveStageGroupEntry({ activePaneId: paneId });
    this._lastEvacuateSig = null;
    this._lastStageSplitSizeSig = null;
    if (this._parkedStageSupported && this._canDriveParkedStage()) {
      const stageIds = this._stagePaneIds();
      const stageIdSet = new Set(stageIds);
      const physicalSet = new Set(this.serverStagePaneIds);
      const extraPhysical = this.serverStagePaneIds.filter((id) => !stageIdSet.has(id));
      if (extraPhysical.length > 0 && stageIds.some((id) => physicalSet.has(id))) {
        this.evacuateOffstage(stageIds.filter((id) => physicalSet.has(id)));
      }
      const isParked = this.panes.get(paneId)?.meta?.parked === true || (physicalSet.size > 0 && !physicalSet.has(paneId));
      if (isParked) {
        const direction = (dir === 'top' || dir === 'bottom') ? 'vertical' : 'horizontal';
        const before = dir === 'left' || dir === 'top';
        this.stageJoin(paneId, { anchorPaneId: anchor, direction, before });
      }
    }
    this._renderTree({ animate: true, immediateOrder: true });
    this._syncActivePaneState();
    this._reportPaneFocus();
    this._syncStageZoom();
    if (this._spatialFlipUntil <= Date.now()) this.fit();
    this._notifyStageView({ persist: true });
    const entry = this.panes.get(paneId);
    if (!this._isMobile()) entry?.term?.focus?.();
    return true;
  }

  unstagePane(paneId = this.activePaneId) {
    if (this.disposed || !this._isSpatialFocusMode() || !this.stageGroup) return false;
    if (countStagePanes(this.stageGroup) <= 1 || !containsStagePane(this.stageGroup, paneId)) return false;

    const { workers } = this._getActiveTeamSnapshot();
    const childWorkerIdsToBreak = [];
    if (this._findActiveWorkerByPaneId(paneId)) {
      childWorkerIdsToBreak.push(paneId);
    }
    for (const w of workers) {
      if (w.parent_pane_id === paneId && w.pane_id && containsStagePane(this.stageGroup, w.pane_id)) {
        childWorkerIdsToBreak.push(w.pane_id);
      }
    }

    let nextRoot = this.stageGroup;
    let firstRemovedNextActive = null;
    const toRemove = [paneId, ...childWorkerIdsToBreak.filter((id) => id !== paneId)];
    for (const id of toRemove) {
      if (!containsStagePane(nextRoot, id)) continue;
      const removed = removePaneFromStageGroup(nextRoot, id);
      if (!firstRemovedNextActive) firstRemovedNextActive = removed.nextActivePaneId;
      nextRoot = removed.root;
    }

    if (!nextRoot) {
      const remainingLive = [...this.panes.keys()].find((id) => !toRemove.includes(id));
      if (!remainingLive) return false;
      nextRoot = createStageGroup(remainingLive);
    }

    this._breakJoinedWorkers(childWorkerIdsToBreak);
    this.stageGroup = nextRoot;
    const remaining = [...collectStagePaneIds(this.stageGroup)].filter((id) => this.panes.has(id));
    if (!remaining.length) return false;
    if (toRemove.includes(this.activePaneId) || !containsStagePane(this.stageGroup, this.activePaneId)) {
      this.activePaneId = (firstRemovedNextActive && remaining.includes(firstRemovedNextActive)) ? firstRemovedNextActive : remaining[0];
      if (this._isMobile() || !this.soloClient) this._localActivePaneId = this.activePaneId;
    }
    for (const id of toRemove) {
      if (this.panes.has(id)) this._recordPaneFocusTime(id);
    }
    this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
    this._lastEvacuateSig = null;
    this._lastStageSplitSizeSig = null;
    let parkedSent = false;
    if (this._parkedStageSupported && this._canDriveParkedStage()) {
      const physicalSet = new Set(this.serverStagePaneIds);
      const toPark = toRemove.filter((id) => this.panes.has(id) && (!physicalSet.size || physicalSet.has(id)));
      if (toPark.length) {
        parkedSent = this.stagePark(toPark);
      }
    }
    this._renderTree({ animate: true, immediateOrder: true });
    this._syncActivePaneState();
    this._publishContext();
    this._reportPaneFocus();
    this._syncStageZoom();
    if (this.status === 'live' && !this._canDriveTmuxZoom() && !parkedSent && (this.soloClient || this._isMobile() || this.sizeLease === 'owner')) {
      this._send({ type: 'select-pane', paneId: this.activePaneId });
    }
    if (this._spatialFlipUntil <= Date.now()) this.fit();
    this._notifyStageView({ persist: true });
    return true;
  }

  selectStageGroup(groupId, { focusPaneId = null, worker = null } = {}) {
    if (this.disposed || !groupId) return false;
    if (groupId.startsWith('team:')) {
      const parentPaneId = groupId.slice(5);
      if (!this.panes.has(parentPaneId)) return false;
      const ok = this.selectPane(parentPaneId);
      if (ok && worker && (!worker.pane_id || !containsStagePane(this.stageGroup, worker.pane_id))) {
        this.global?.AnymuxTeamDock?.performAction?.('join', {
          worker,
          direction: 'right',
          targetPaneId: parentPaneId,
        });
      }
      return ok;
    }
    const targetGroup = this.stageGroups.find((g) => g.id === groupId);
    if (!targetGroup) return false;
    const liveIds = [...collectStagePaneIds(targetGroup.root)].filter((id) => this.panes.has(id));
    if (!liveIds.length) return false;
    const targetPaneId = (focusPaneId && liveIds.includes(focusPaneId))
      ? focusPaneId
      : (targetGroup.activePaneId && liveIds.includes(targetGroup.activePaneId) ? targetGroup.activePaneId : liveIds[0]);
    const ok = this.selectPane(targetPaneId);
    if (ok && worker && (!worker.pane_id || !containsStagePane(this.stageGroup, worker.pane_id))) {
      this.global?.AnymuxTeamDock?.performAction?.('join', {
        worker,
        direction: 'right',
        targetPaneId: (worker.parent_pane_id && liveIds.includes(worker.parent_pane_id)) ? worker.parent_pane_id : targetPaneId,
      });
    }
    return ok;
  }

  dissolveStageGroup(groupId = this.activeStageGroupId) {
    if (this.disposed || !groupId) return false;
    const targetGroup = this.stageGroups.find((g) => g.id === groupId);
    if (!targetGroup) return false;
    const leafIds = [...collectStagePaneIds(targetGroup.root)];
    this._breakJoinedWorkers(leafIds);
    this.stageGroups = dissolveStageGroupById(this.stageGroups, groupId);

    if (groupId === this.activeStageGroupId) {
      this.activeStageGroupId = null;
      const keepPane = (this.activePaneId && this.panes.has(this.activePaneId) && !this._findActiveWorkerByPaneId(this.activePaneId))
        ? this.activePaneId
        : (leafIds.find((id) => this.panes.has(id) && !this._findActiveWorkerByPaneId(id)) || leafIds.find((id) => this.panes.has(id)) || this.activePaneId);
      if (keepPane && this.panes.has(keepPane)) {
        this.activePaneId = keepPane;
        if (this._isMobile() || !this.soloClient) this._localActivePaneId = keepPane;
        this.stageGroup = createStageGroup(keepPane);
      }
      for (const id of leafIds) {
        if (id !== keepPane && this.panes.has(id)) this._recordPaneFocusTime(id);
      }
      this._lastEvacuateSig = null;
      this._lastStageSplitSizeSig = null;
      if (this._parkedStageSupported && this._canDriveParkedStage() && keepPane) {
        const physicalSet = new Set(this.serverStagePaneIds);
        const toPark = leafIds.filter((id) => id !== keepPane && this.panes.has(id) && (!physicalSet.size || physicalSet.has(id)));
        if (toPark.length) {
          this.stagePark(toPark);
        } else if (this.panes.get(keepPane)?.meta?.parked === true) {
          this.stageSwitch(keepPane);
        }
      }
      this._renderTree({ animate: true, immediateOrder: true });
      this._syncActivePaneState();
      this._publishContext();
      this._reportPaneFocus();
      this._syncStageZoom();
      if (this._spatialFlipUntil <= Date.now()) this.fit();
      this._notifyStageView({ persist: true });
      return true;
    }

    this._refreshSpatialCards({ immediateOrder: true });
    this._notifyStageView({ persist: true });
    return true;
  }

  soloStagePane(paneId = this.activePaneId) {
    if (this.disposed || !paneId || !this.panes.has(paneId)) return false;
    const activeGroup = this.activeStageGroupId
      ? this.stageGroups.find((g) => g.id === this.activeStageGroupId)
      : null;
    if (activeGroup && containsStagePane(activeGroup.root, paneId)) {
      this.activePaneId = paneId;
      if (this._isMobile() || !this.soloClient) this._localActivePaneId = paneId;
      return this.dissolveStageGroup(activeGroup.id);
    }
    if (this.activeStageGroupId) {
      this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
    }
    this.stageGroups = removePaneFromStageGroups(this.stageGroups, paneId);
    this.activeStageGroupId = null;
    this.stageGroup = createStageGroup(paneId);
    this.activePaneId = paneId;
    if (this._isMobile() || !this.soloClient) this._localActivePaneId = paneId;
    this._lastEvacuateSig = null;
    this._lastStageSplitSizeSig = null;
    if (this._parkedStageSupported && this._canDriveParkedStage()) {
      const physicalSet = new Set(this.serverStagePaneIds);
      if (this.panes.get(paneId)?.meta?.parked === true || (physicalSet.size > 0 && !physicalSet.has(paneId))) {
        this.stageSwitch(paneId);
      } else if (physicalSet.size > 1) {
        this.evacuateOffstage([paneId]);
      }
    }
    this._renderTree({ animate: true, immediateOrder: true });
    this._syncActivePaneState();
    this._reportPaneFocus();
    this._syncStageZoom();
    if (this._spatialFlipUntil <= Date.now()) this.fit();
    this._notifyStageView({ persist: true });
    return true;
  }

  handleStageDrop({ sourcePaneId, targetPaneId, zone } = {}) {
    if (this.disposed || !sourcePaneId || !this.panes.has(sourcePaneId)) return false;
    const anchor = targetPaneId && this.panes.has(targetPaneId) ? targetPaneId : (this.activePaneId || this._stagePaneIds()[0]);
    if (!anchor || sourcePaneId === anchor) return false;
    if (zone === 'center') {
      const otherGroup = findStageGroupByPane(this.stageGroups, sourcePaneId);
      if (otherGroup && otherGroup.id !== this.activeStageGroupId) {
        this.stageGroups = removePaneFromStageGroups(this.stageGroups, sourcePaneId);
      }
      const toBreak = [];
      if (this._findActiveWorkerByPaneId(anchor)) toBreak.push(anchor);
      const { workers } = this._getActiveTeamSnapshot();
      for (const w of workers) {
        if (w.parent_pane_id === anchor && w.pane_id && containsStagePane(this.stageGroup, w.pane_id)) {
          toBreak.push(w.pane_id);
        }
      }
      if (toBreak.length) {
        for (const wid of toBreak) {
          if (wid !== anchor && containsStagePane(this.stageGroup, wid)) {
            this.stageGroup = removePaneFromStageGroup(this.stageGroup, wid).root || this.stageGroup;
          }
        }
        this._breakJoinedWorkers(toBreak);
      }
      this.stageGroup = replacePaneInStageGroup(this.stageGroup, anchor, sourcePaneId);
      this.activePaneId = sourcePaneId;
      if (this._isMobile() || !this.soloClient) this._localActivePaneId = sourcePaneId;
      this._syncActiveStageGroupEntry({ activePaneId: sourcePaneId });
      this._lastEvacuateSig = null;
      this._lastStageSplitSizeSig = null;
      if (this._parkedStageSupported && this._canDriveParkedStage()) {
        const physicalSet = new Set(this.serverStagePaneIds);
        const sourceIsParked = this.panes.get(sourcePaneId)?.meta?.parked === true || (physicalSet.size > 0 && !physicalSet.has(sourcePaneId));
        if (sourceIsParked) {
          this.stageSwitch(sourcePaneId, { targetPaneId: anchor });
        } else if (physicalSet.size > this._stagePaneIds().length) {
          this.evacuateOffstage(this._stagePaneIds());
        }
      }
      this._renderTree({ animate: true });
      this._syncActivePaneState();
      this._publishContext();
      this._reportPaneFocus();
      this._syncStageZoom();
      if (this._spatialFlipUntil <= Date.now()) this.fit();
      this._notifyStageView({ persist: true });
      return true;
    }
    if (['left', 'right', 'top', 'bottom'].includes(zone)) {
      return this.splitPaneIntoStage(sourcePaneId, zone, anchor);
    }
    return false;
  }

  _buildPaneDragPayload({ paneId, paneIds = null, groupId = null, stageGroup = null } = {}) {
    const rawIds = Array.isArray(paneIds) && paneIds.length ? paneIds : (paneId ? [paneId] : []);
    const uniqueIds = [...new Set(rawIds.filter((id) => typeof id === 'string' && id))];
    const primaryPaneId = (paneId && uniqueIds.includes(paneId)) ? paneId : (uniqueIds[0] || paneId || '');
    const serializedGroup = uniqueIds.length >= 2 && stageGroup ? serializeStageGroup(stageGroup) : null;
    const isGroup = uniqueIds.length >= 2 && Boolean(serializedGroup);
    return {
      kind: 'stage-pane',
      serverId: this.target.serverId,
      sessionId: this.target.sessionId,
      windowId: this.target.windowId,
      paneId: primaryPaneId,
      paneIds: uniqueIds.length ? uniqueIds : (primaryPaneId ? [primaryPaneId] : []),
      groupId: isGroup ? (groupId || null) : null,
      stageGroup: isGroup ? serializedGroup : null,
      sourcePaneCount: this.panes.size,
    };
  }

  _clearPaneDragContext({ onlyOwnWindow = false } = {}) {
    const current = this.global?.__anymuxPaneDrag;
    if (onlyOwnWindow && current && (current.serverId !== this.target.serverId || current.windowId !== this.target.windowId)) {
      return;
    }
    if (current?.kind === 'stage-pane') {
      this.global.__anymuxPaneDrag = null;
    }
    if (!onlyOwnWindow || current) {
      this.global?.document?.body?.classList?.remove('is-dragging-pane');
    }
  }

  removeMovedPanesFromStage(paneIds) {
    if (this.disposed) return false;
    const movedList = [...new Set((Array.isArray(paneIds) ? paneIds : [paneIds]).filter((id) => typeof id === 'string' && id))];
    if (!movedList.length) return false;
    const movedSet = new Set(movedList);
    let changed = false;

    const prevGroupsJson = JSON.stringify(serializeStageGroups(this.stageGroups));
    let nextGroups = this.stageGroups;
    for (const id of movedSet) {
      nextGroups = removePaneFromStageGroups(nextGroups, id);
    }
    if (JSON.stringify(serializeStageGroups(nextGroups)) !== prevGroupsJson) {
      this.stageGroups = nextGroups;
      changed = true;
    }

    if (this.activeStageGroupId && !this.stageGroups.some((g) => g.id === this.activeStageGroupId)) {
      this.activeStageGroupId = null;
      changed = true;
    }

    if (this.stageGroup) {
      let nextRoot = this.stageGroup;
      let removedFromStage = false;
      for (const id of movedSet) {
        if (!nextRoot) break;
        if (containsStagePane(nextRoot, id)) {
          nextRoot = removePaneFromStageGroup(nextRoot, id).root;
          removedFromStage = true;
        }
      }
      if (removedFromStage) {
        if (!nextRoot) {
          const fallbackId = [...this.panes.keys()].find((id) => !movedSet.has(id)) || null;
          nextRoot = fallbackId ? createStageGroup(fallbackId) : null;
        }
        this.stageGroup = nextRoot;
        changed = true;
      }
    }

    if (changed) {
      this._notifyStageView({ persist: true });
    }
    return changed;
  }

  _shouldSqueezeDeck() {
    if (this.stageMode !== 'cockpit' || this.cockpitLayout === 'edge') return false;
    const w = this.treeHost?.clientWidth || this.viewport?.clientWidth || this.container?.clientWidth || 0;
    if (!w) return false;
    return this._autoSqueezedToDeck ? w < 460 : w < 440;
  }

  _notifyStageView(meta = null) {
    this.onStageViewChange(this.getStageViewState(), meta || { persist: false });
  }

  applyStageViewPrefs(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    this._hasSavedStageView = true;
    this._tmuxDrivenStage = false;
    const nextMode = ['tile', 'cockpit', 'deck', 'ribbon', 'workplane'].includes(prefs.mode) ? prefs.mode : this.stageMode;
    const nextCockpit = ['right', 'left', 'both', 'edge'].includes(prefs.cockpitLayout) ? prefs.cockpitLayout : this.cockpitLayout;
    const nextRibbon = [55, 68, 82].includes(Number(prefs.ribbonWidthPct)) ? Number(prefs.ribbonWidthPct) : this.ribbonWidthPct;
    const nextStageGroup = prefs.stageGroup ? deserializeStageGroup(prefs.stageGroup) : null;
    const liveIds = this.panes.size ? new Set(this.panes.keys()) : null;
    const hasExplicitGroups = Array.isArray(prefs.stageGroups);
    let nextGroups = hasExplicitGroups ? deserializeStageGroups(prefs.stageGroups, liveIds, { preferGroupId: prefs.activeStageGroupId }) : this.stageGroups;
    let nextActiveGroupId = (typeof prefs.activeStageGroupId === 'string' && nextGroups.some((g) => g.id === prefs.activeStageGroupId))
      ? prefs.activeStageGroupId
      : null;
    if (!nextGroups.length && nextStageGroup && countStagePanes(nextStageGroup) >= 2) {
      const migrated = upsertStageGroup([], { root: nextStageGroup, activePaneId: this.activePaneId });
      nextGroups = migrated.groups;
      nextActiveGroupId = migrated.activeGroupId;
    }
    const nextGroupKey = nextStageGroup ? stageGroupTopologyKey(nextStageGroup) : '';
    const curGroupKey = this.stageGroup ? stageGroupTopologyKey(this.stageGroup) : '';
    const groupsChanged = JSON.stringify(serializeStageGroups(nextGroups)) !== JSON.stringify(serializeStageGroups(this.stageGroups))
      || nextActiveGroupId !== this.activeStageGroupId;
    const changed = nextMode !== this.stageMode || nextCockpit !== this.cockpitLayout || nextRibbon !== this.ribbonWidthPct
      || (nextStageGroup && nextGroupKey !== curGroupKey) || groupsChanged;
    this.cockpitLayout = nextCockpit;
    this.ribbonWidthPct = nextRibbon;
    if (!changed) {
      this._notifyStageView({ persist: false });
      return;
    }
    this._captureConnectedPaneScrollAnchors({ lock: true, lockMs: 1500 });
    this.stageGroups = nextGroups;
    this.activeStageGroupId = nextActiveGroupId;
    const wasSpatial = this._isSpatialFocusMode();
    if (this._isSpatialFocusMode(nextMode)) {
      if (!wasSpatial) this._prevNonZoomMode = this.stageMode;
      this.stageMode = nextMode;
      const activeGroupEntry = nextActiveGroupId ? nextGroups.find((g) => g.id === nextActiveGroupId) : null;
      if (activeGroupEntry) {
        this.stageGroup = activeGroupEntry.root;
      } else if (nextStageGroup) {
        this.stageGroup = liveIds ? pruneStageGroup(nextStageGroup, liveIds, this.activePaneId) : nextStageGroup;
        this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
      } else {
        const matched = this.activePaneId ? findStageGroupByPane(this.stageGroups, this.activePaneId) : null;
        if (matched) {
          this.activeStageGroupId = matched.id;
          this.stageGroup = matched.root;
        } else if (!wasSpatial && this.activePaneId) {
          this.activeStageGroupId = null;
          this.stageGroup = createStageGroup(this.activePaneId);
        }
      }
      if (this.stageGroup && this.panes.size && (!this.activePaneId || !containsStagePane(this.stageGroup, this.activePaneId))) {
        const candidate = (activeGroupEntry?.activePaneId && this.panes.has(activeGroupEntry.activePaneId))
          ? activeGroupEntry.activePaneId
          : this._stagePaneIds()[0];
        if (candidate) {
          this.activePaneId = candidate;
          if (this._isMobile() || !this.soloClient) this._localActivePaneId = candidate;
        }
      }
      this._autoSqueezedToDeck = this._shouldSqueezeDeck();
      this._renderTree({ animate: false });
      this._syncActivePaneState();
      this._reportPaneFocus();
      if (this._parkedStageSupported) this._syncParkedStageMembership();
      else this._syncStageZoom();
    } else {
      this.stageMode = nextMode;
      this._autoSqueezedToDeck = false;
      if (this._parkedStageSupported) {
        if ((nextMode === 'ribbon' || nextMode === 'workplane') && this._canDriveParkedStage() && this.serverStagePaneIds.length > 1) {
          this.evacuateOffstage([this.activePaneId || this.serverStagePaneIds[0]]);
        }
      } else {
        this._syncStageZoom();
      }
      this._renderTree({ animate: false });
      this._syncActivePaneState();
      this._reportPaneFocus();
    }
    this.fit();
    this._notifyStageView({ persist: false });
  }

  getStageViewState() {
    const serializedGroup = this.stageGroup ? serializeStageGroup(this.stageGroup) : null;
    const serializedGroups = serializeStageGroups(this.stageGroups);
    const activeStageGroupId = (this.activeStageGroupId && serializedGroups.some((g) => g.id === this.activeStageGroupId))
      ? this.activeStageGroupId
      : null;
    return {
      mode: this.stageMode,
      cockpitLayout: this.cockpitLayout,
      ribbonWidthPct: this.ribbonWidthPct,
      workplaneZoom: this.workplaneState.zoom,
      zoomed: this.zoomed,
      parkedStage: this._parkedStageSupported,
      activePaneId: this.activePaneId,
      stagePaneIds: this._stagePaneIds(),
      serverStagePaneIds: [...this.serverStagePaneIds],
      stageGroup: serializedGroup,
      stageGroups: serializedGroups,
      activeStageGroupId,
      paneCount: this.panes.size,
      layoutTree: this.layoutTree,
      panes: [...this.panes.values()].map((entry) => ({
        id: entry.paneId,
        index: entry.meta?.index ?? 0,
        logicalOrder: entry.meta?.logicalOrder ?? entry.meta?.index ?? 0,
        parked: Boolean(entry.meta?.parked),
        physicalWindowId: entry.meta?.physicalWindowId || this.target.windowId,
        title: entry.titleEl?.textContent || entry.meta?.title || entry.meta?.command || entry.paneId,
        status: resolvePaneStatus(this.global, this.target.serverId, entry.paneId, entry.meta),
        width: entry.meta?.width,
        height: entry.meta?.height,
        active: entry.paneId === this.activePaneId,
      })),
    };
  }

  _togglePaneZoom(paneId = this.activePaneId) {
    if (!paneId || !this.panes.has(paneId)) return false;
    if (this._isPaneFocusedStage(paneId)) {
      this.setStageMode(this._prevNonZoomMode || 'tile');
      return true;
    }
    if (this.panes.size > 1) {
      if (this.activePaneId !== paneId) this.selectPane(paneId);
      this.setStageMode('cockpit');
      return true;
    }
    return this.zoomPane(paneId);
  }

  setStageMode(mode) {
    if (!['tile', 'cockpit', 'deck', 'ribbon', 'workplane'].includes(mode)) return;
    this._pendingStageNewSelect = null;
    this._hasSavedStageView = true;
    this._tmuxDrivenStage = false;
    this._lastAutoRezoomAt = 0;
    this._captureConnectedPaneScrollAnchors({ lock: true, lockMs: 1500 });
    const wasSpatial = this._isSpatialFocusMode();
    if (this._isSpatialFocusMode(mode)) {
      if (!wasSpatial) {
        this._prevNonZoomMode = this.stageMode;
        const savedGroup = this.activePaneId ? findStageGroupByPane(this.stageGroups, this.activePaneId) : null;
        if (savedGroup) {
          this.activeStageGroupId = savedGroup.id;
          this.stageGroup = savedGroup.root;
        } else if (this.activePaneId) {
          this.activeStageGroupId = null;
          this.stageGroup = createStageGroup(this.activePaneId);
        }
      }
      this.stageMode = mode;
      this._autoSqueezedToDeck = this._shouldSqueezeDeck();
      this._lastEvacuateSig = null;
      this._lastStageSplitSizeSig = null;
      if (this._parkedStageSupported) this._syncParkedStageMembership();
      this._renderTree({ animate: true });
      this._syncActivePaneState();
      this._publishContext();
      this._reportPaneFocus();
      this._syncStageZoom();
    } else {
      this.stageMode = mode;
      this._autoSqueezedToDeck = false;
      this._lastEvacuateSig = null;
      this._lastStageSplitSizeSig = null;
      if (this._parkedStageSupported) {
        if (mode === 'tile') {
          this._joinParkedPanesForTile();
        } else if ((mode === 'ribbon' || mode === 'workplane') && this._canDriveParkedStage() && this.serverStagePaneIds.length > 1) {
          this.evacuateOffstage([this.activePaneId || this.serverStagePaneIds[0]]);
        }
      } else {
        this._syncStageZoom();
      }
      this._renderTree({ animate: true });
      this._syncActivePaneState();
      this._publishContext();
      this._reportPaneFocus();
    }
    this.fit();
    this._notifyStageView({ persist: true });
  }

  setCockpitLayout(layout) {
    if (!['right', 'left', 'both', 'edge'].includes(layout)) return;
    this.cockpitLayout = layout;
    if (this.stageMode !== 'cockpit') {
      this.setStageMode('cockpit');
      return;
    }
    this._autoSqueezedToDeck = this._shouldSqueezeDeck();
    this._renderTree({ animate: true });
    this.fit();
    this._notifyStageView({ persist: true });
  }

  setRibbonWidthPct(pct) {
    const val = Number(pct);
    if (![55, 68, 82].includes(val)) return;
    this.ribbonWidthPct = val;
    if (this.stageMode === 'ribbon') {
      this._renderTree({ animate: true });
      this.fit();
    }
    this._notifyStageView({ persist: true });
  }

  setWorkplaneZoom(z) {
    const val = Number(z);
    if (!Number.isFinite(val) || val <= 0) return;
    this.workplaneState.zoom = val;
    if (this.stageMode === 'workplane') this._renderTree({ animate: false });
    this._notifyStageView();
  }

  resetWorkplaneView() {
    this.workplaneState.panX = 0;
    this.workplaneState.panY = 0;
    this.workplaneState.zoom = 1;
    if (this.stageMode === 'workplane') this._renderTree({ animate: false });
    this._notifyStageView();
  }

  _renderLeaseBar() {
    try {
      const doc = this.global.document;
      this.leaseBar.replaceChildren();
      const usePerPaneTakeovers = Boolean(this.panes.size > 1 && this.paneLeases && !this._passive);
      if (this.sizeLease === 'observer') {
        if (usePerPaneTakeovers) {
          this.leaseBar.hidden = true;
          this.leaseBar.className = 'seam-lease-bar';
          this.leaseBar.removeAttribute('role');
          this.leaseBar.removeAttribute('aria-live');
          return;
        }
        if (!this._leaseCollapsed) {
          this.leaseBar.hidden = false;
          this.leaseBar.className = 'seam-lease-bar is-overlay is-driving';
          this.leaseBar.setAttribute('role', 'status');
          this.leaseBar.setAttribute('aria-live', 'polite');

          const card = doc.createElement('div');
          card.className = 'seam-takeover-card';

          const iconWrap = doc.createElement('div');
          iconWrap.className = 'seam-takeover-icon is-compact';
          iconWrap.innerHTML = PANE_ICONS.device;
          const dot = doc.createElement('span');
          dot.className = 'seam-takeover-dot';
          dot.setAttribute('aria-hidden', 'true');
          iconWrap.append(dot);

          const title = doc.createElement('span');
          title.className = 'seam-takeover-title';
          title.textContent = '其他端控制中';

          const actions = doc.createElement('div');
          actions.className = 'seam-takeover-actions';
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'seam-lease-btn is-primary is-compact';
          btn.disabled = this._leasePending;
          btn.textContent = this._leasePending ? '正在接管…' : '接管控制';
          btn.addEventListener('click', () => this.takeover());
          actions.append(btn);

          const minBtn = doc.createElement('button');
          minBtn.type = 'button';
          minBtn.className = 'seam-takeover-min';
          minBtn.title = '收起到右侧';
          minBtn.setAttribute('aria-label', '收起');
          minBtn.innerHTML = PANE_ICONS.close;
          minBtn.addEventListener('click', () => {
            this._leaseCollapsed = true;
            this._renderLeaseBar();
          });

          card.append(iconWrap, title, actions, minBtn);
          this.leaseBar.append(card);
          return;
        }

        this.leaseBar.hidden = false;
        this.leaseBar.className = 'seam-lease-bar is-chip is-driving';
        this.leaseBar.setAttribute('role', 'status');
        this.leaseBar.removeAttribute('aria-live');

        const chip = doc.createElement('div');
        chip.className = 'seam-takeover-chip';

        const iconWrap = doc.createElement('span');
        iconWrap.className = 'seam-takeover-icon is-compact';
        iconWrap.innerHTML = PANE_ICONS.device;
        const dot = doc.createElement('span');
        dot.className = 'seam-takeover-dot';
        dot.setAttribute('aria-hidden', 'true');
        iconWrap.append(dot);

        const expandBtn = doc.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'seam-chip-expand';
        expandBtn.textContent = '其他端控制中';
        expandBtn.title = '展开控制详情';
        expandBtn.addEventListener('click', () => {
          this._leaseCollapsed = false;
          this._renderLeaseBar();
        });

        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'seam-lease-btn is-primary is-compact';
        btn.disabled = this._leasePending;
        btn.textContent = this._leasePending ? '正在接管…' : '接管';
        btn.addEventListener('click', () => this.takeover());

        chip.append(iconWrap, expandBtn, btn);
        this.leaseBar.append(chip);
        return;
      }

      if (this.sizeLease === 'follow-foreign' || this.sizeLease === 'follow-peer') {
        if (this.sizeLease === 'follow-peer' && this.activePaneId && this.paneLeases && this.paneLeases[this.activePaneId]?.inputAllowed === false) {
          this.leaseBar.hidden = true;
          this.leaseBar.className = 'seam-lease-bar';
          this.leaseBar.removeAttribute('role');
          this.leaseBar.removeAttribute('aria-live');
          return;
        }
        const activePane = this.activePaneId && this.panes.get(this.activePaneId);
        const dispCols = this.sizeLease === 'follow-peer' ? (activePane?.meta?.width || this.windowCols) : this.windowCols;
        const dispRows = this.sizeLease === 'follow-peer' ? (activePane?.meta?.height || this.windowRows) : this.windowRows;
        const mobileTarget = this._isMobile() && this.sizeLease === 'follow-peer' ? this._measureMobileTargetGrid(activePane) : null;
        if (
          this._multiClientLayoutSupported
          && this.panes.size > 1
          && mobileTarget
          && dispCols > 0
          && dispRows > 0
          && Math.abs(dispCols - mobileTarget.cols) <= 2
          && Math.abs(dispRows - mobileTarget.rows) <= 2
        ) {
          this.leaseBar.hidden = true;
          this.leaseBar.className = 'seam-lease-bar';
          this.leaseBar.removeAttribute('role');
          this.leaseBar.removeAttribute('aria-live');
          return;
        }
        this.leaseBar.hidden = false;
        this.leaseBar.className = 'seam-lease-bar is-chip is-held';
        this.leaseBar.setAttribute('role', 'status');
        this.leaseBar.removeAttribute('aria-live');

        const chip = doc.createElement('div');
        chip.className = 'seam-takeover-chip';
        const iconWrap = doc.createElement('span');
        iconWrap.className = 'seam-takeover-icon is-compact';
        iconWrap.innerHTML = PANE_ICONS.device;
        const label = doc.createElement('span');
        label.className = 'seam-chip-label';
        const isMobileTooNarrow = Boolean(mobileTarget && dispCols > 0 && dispCols < Math.floor(mobileTarget.cols * 0.6));
        label.title = this.sizeLease === 'follow-peer'
          ? (isMobileTooNarrow
            ? '当前窗格在其他端平铺布局下过窄，点击可为手机端单独适配尺寸'
            : '其他端控制窗口布局，当前窗格可直接操作并自动缩放适配')
          : '其他客户端正在控制窗口尺寸，当前可继续输入';
        label.textContent = (this.sizeLease === 'follow-peer'
          ? (isMobileTooNarrow ? '窗格过窄 ' : '跟随尺寸 ')
          : '其他端尺寸 ') + dispCols + '×' + dispRows;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'seam-lease-btn is-primary is-compact';
        btn.disabled = this._leasePending;
        btn.textContent = this._leasePending ? '正在接管…' : (this.sizeLease === 'follow-peer' ? (isMobileTooNarrow ? '适配手机尺寸' : '适配尺寸') : '接管尺寸');
        btn.addEventListener('click', () => (
          this.sizeLease === 'follow-peer'
            ? this.takeover({ paneId: this.activePaneId, claimSize: true })
            : this.takeover()
        ));
        chip.append(iconWrap, label, btn);
        this.leaseBar.append(chip);
        return;
      }

      if (this.sizeLease === 'owner' && this.foreignClient && !this._isMobile()) {
        this.leaseBar.hidden = false;
        this.leaseBar.className = 'seam-lease-bar is-chip is-taken';
        this.leaseBar.setAttribute('role', 'status');
        this.leaseBar.removeAttribute('aria-live');

        const chip = doc.createElement('div');
        chip.className = 'seam-takeover-chip';
        const label = doc.createElement('span');
        label.className = 'seam-chip-label';
        label.textContent = '已接管尺寸 ' + this.windowCols + '×' + this.windowRows;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'seam-lease-btn is-compact';
        btn.textContent = '恢复跟随';
        btn.addEventListener('click', () => this.releaseTakeover());
        chip.append(label, btn);
        this.leaseBar.append(chip);
        return;
      }

      this.leaseBar.hidden = true;
      this.leaseBar.className = 'seam-lease-bar';
      this.leaseBar.removeAttribute('role');
      this.leaseBar.removeAttribute('aria-live');
    } finally {
      if (this.nativeTerminal) this._scheduleNativeGeometry();
    }
  }

  _renderPaneTakeovers() {
    const doc = this.global.document;
    const allowPerPaneOnObserver = Boolean(this.panes.size > 1 && this.paneLeases && !this._passive);
    for (const entry of this.panes.values()) {
      if (!entry.takeoverEl) continue;
      const lease = this.paneLeases?.[entry.paneId];
      const drivenRemotely = Boolean((this.sizeLease !== 'observer' || allowPerPaneOnObserver) && lease && lease.inputAllowed === false);
      entry.el.classList.toggle('is-driven-remote', drivenRemotely);
      if (!drivenRemotely) {
        entry.takeoverEl.hidden = true;
        entry.takeoverEl.className = 'seam-pane-takeover';
        entry.takeoverEl.replaceChildren();
        entry.takeoverCollapsed = false;
        continue;
      }

      const driverLabel = lease.driverDevice === 'mobile'
        ? '手机端'
        : (this._isMobile() && lease.driverDevice === 'desktop' ? '电脑端' : '其他端');
      entry.takeoverEl.hidden = false;
      if (!entry.takeoverCollapsed) {
        entry.takeoverEl.className = 'seam-pane-takeover is-overlay';
        const card = doc.createElement('div');
        card.className = 'seam-takeover-card is-pane';

        const iconWrap = doc.createElement('div');
        iconWrap.className = 'seam-takeover-icon is-compact';
        iconWrap.innerHTML = PANE_ICONS.device;
        const dot = doc.createElement('span');
        dot.className = 'seam-takeover-dot';
        dot.setAttribute('aria-hidden', 'true');
        iconWrap.append(dot);

        const title = doc.createElement('span');
        title.className = 'seam-takeover-title';
        title.textContent = driverLabel + '控制中';

        const actions = doc.createElement('div');
        actions.className = 'seam-takeover-actions';
        const paneBtn = doc.createElement('button');
        paneBtn.type = 'button';
        paneBtn.className = 'seam-lease-btn is-primary is-compact';
        paneBtn.disabled = this._leasePending;
        paneBtn.textContent = this._leasePending ? '正在接管…' : '接管此窗格';
        paneBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          this.takeover({ paneId: entry.paneId });
        });
        actions.append(paneBtn);

        if (this.panes.size > 1) {
          const allBtn = doc.createElement('button');
          allBtn.type = 'button';
          allBtn.className = 'seam-lease-btn is-compact is-secondary-action';
          allBtn.disabled = this._leasePending;
          allBtn.textContent = '接管全部';
          allBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this.takeover();
          });
          actions.append(allBtn);
        }

        const minBtn = doc.createElement('button');
        minBtn.type = 'button';
        minBtn.className = 'seam-takeover-min';
        minBtn.title = '收起到右侧';
        minBtn.setAttribute('aria-label', '收起');
        minBtn.innerHTML = PANE_ICONS.close;
        minBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          entry.takeoverCollapsed = true;
          this._renderPaneTakeovers();
        });

        card.append(iconWrap, title, actions, minBtn);
        entry.takeoverEl.replaceChildren(card);
      } else {
        entry.takeoverEl.className = 'seam-pane-takeover is-chip';
        const chip = doc.createElement('div');
        chip.className = 'seam-takeover-chip';

        const iconWrap = doc.createElement('span');
        iconWrap.className = 'seam-takeover-icon is-compact';
        iconWrap.innerHTML = PANE_ICONS.device;
        const dot = doc.createElement('span');
        dot.className = 'seam-takeover-dot';
        dot.setAttribute('aria-hidden', 'true');
        iconWrap.append(dot);

        const expandBtn = doc.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'seam-chip-expand';
        expandBtn.textContent = driverLabel;
        expandBtn.title = '展开操作';
        expandBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          entry.takeoverCollapsed = false;
          this._renderPaneTakeovers();
        });

        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'seam-lease-btn is-primary is-compact';
        btn.disabled = this._leasePending;
        btn.textContent = this._leasePending ? '正在接管…' : '接管';
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          this.takeover({ paneId: entry.paneId });
        });

        chip.append(iconWrap, expandBtn, btn);
        entry.takeoverEl.replaceChildren(chip);
      }
    }
    if (this.nativeTerminal) this._scheduleNativeGeometry();
  }

  _isMobile() {
    return Boolean(this.global.MobileUI?.isMobile?.());
  }

  _isMobileSinglePane() {
    return Boolean(this._isMobile() && this.panes.size > 1 && this.activePaneId && this.panes.has(this.activePaneId));
  }

  _isMobileUnzoomedRatioMode() {
    return Boolean(this._isMobile() && !this.zoomed && this.panes.size > 1 && this.activePaneId && this.panes.has(this.activePaneId));
  }

  _closeMobilePaneDrawer() {
    if (!this._mobilePaneDrawerOpen) return;
    this._mobilePaneDrawerOpen = false;
    const drawer = this.mobilePaneBar?.querySelector?.('.seam-mobile-pane-drawer');
    if (drawer) drawer.hidden = true;
    for (const btn of this.mobilePaneBar?.querySelectorAll?.('.seam-mobile-pane-current, .seam-mobile-pane-count') || []) {
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  _renderMobilePaneBar() {
    const doc = this.global.document;
    if (!this._isMobile() || this.panes.size <= 1) {
      this._mobilePaneDrawerOpen = false;
      this.mobilePaneBar.hidden = true;
      this.mobilePaneBar.replaceChildren();
      return;
    }
    this.mobilePaneBar.hidden = false;
    const sorted = [...this.panes.values()].sort((a, b) => (a.meta?.index ?? 0) - (b.meta?.index ?? 0));
    const activeIdx = Math.max(0, sorted.findIndex((item) => item.paneId === this.activePaneId));
    const activeEntry = sorted[activeIdx] || sorted[0];
    const agentIcons = this.global.AgentIcons;

    const formatNum = (entry) => String(Number.isInteger(entry.meta?.index) ? entry.meta.index + 1 : (Number(entry.paneId.slice(1)) || 1));
    const buildIconNode = (entry) => {
      const { isRich, agentInfo, resolvedKind } = this._resolvePaneAgentVisual(entry);
      if (!isRich && agentIcons?.appIcon) {
        const icoWrap = doc.createElement('span');
        icoWrap.className = 'seam-mobile-pane-ico';
        const st = agentInfo?.status;
        const stHtml = (st && st !== 'idle' && st !== 'session_ended' && typeof agentIcons.statusIcon === 'function')
          ? agentIcons.statusIcon(st, agentInfo.unread, {
              surface: 'pane-header',
              updatedAt: agentInfo.updatedAt,
              interactiveKind: agentInfo.interactiveKind,
            })
          : '';
        icoWrap.innerHTML = stHtml + agentIcons.appIcon(resolvedKind);
        return { icoWrap, agentInfo };
      }
      return { icoWrap: null, agentInfo };
    };

    const bar = doc.createElement('div');
    bar.className = 'seam-mobile-pane-bar';

    const pill = doc.createElement('div');
    pill.className = 'seam-mobile-pane-pill';

    const prevBtn = doc.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'seam-mobile-pane-step is-prev';
    prevBtn.setAttribute('aria-label', '上一个窗格');
    prevBtn.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
    prevBtn.addEventListener('click', () => {
      this._closeMobilePaneDrawer();
      const target = sorted[(activeIdx - 1 + sorted.length) % sorted.length];
      if (target) this.selectPane(target.paneId);
    });

    const createMobilePerfPill = (paneId) => {
      const el = doc.createElement('span');
      el.className = 'pane-pill-perf';
      el.dataset.perfPane = paneId;
      el.dataset.perfVariant = 'inline';
      el.dataset.perfSingle = '1';
      el.hidden = true;
      return el;
    };

    const currentBtn = doc.createElement('button');
    currentBtn.type = 'button';
    currentBtn.className = 'seam-mobile-pane-current';
    currentBtn.setAttribute('aria-label', '切换窗格列表');
    currentBtn.setAttribute('aria-expanded', String(Boolean(this._mobilePaneDrawerOpen)));
    const { icoWrap: activeIco } = buildIconNode(activeEntry);
    const activeTitle = doc.createElement('span');
    activeTitle.className = 'seam-mobile-pane-current-name';
    activeTitle.textContent = activeEntry.titleEl?.textContent || activeEntry.meta?.command || ('窗格 ' + formatNum(activeEntry));
    const activeIdxEl = doc.createElement('span');
    activeIdxEl.className = 'seam-mobile-pane-current-idx';
    activeIdxEl.textContent = (activeIdx + 1) + '/' + sorted.length;
    if (activeIco) currentBtn.append(activeIco);
    currentBtn.append(activeTitle, createMobilePerfPill(activeEntry.paneId), activeIdxEl);

    const nextBtn = doc.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'seam-mobile-pane-step is-next';
    nextBtn.setAttribute('aria-label', '下一个窗格');
    nextBtn.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
    nextBtn.addEventListener('click', () => {
      this._closeMobilePaneDrawer();
      const target = sorted[(activeIdx + 1) % sorted.length];
      if (target) this.selectPane(target.paneId);
    });

    pill.append(prevBtn, currentBtn, nextBtn);

    const countBtn = doc.createElement('button');
    countBtn.type = 'button';
    countBtn.className = 'seam-mobile-pane-count';
    countBtn.setAttribute('aria-label', '所有窗格 (' + sorted.length + ')');
    countBtn.setAttribute('aria-expanded', String(Boolean(this._mobilePaneDrawerOpen)));
    const otherAttention = sorted.some((entry) => {
      if (entry.paneId === this.activePaneId) return false;
      if (entry.el.classList.contains('is-needs-you')) return true;
      const st = this._resolvePaneAgentVisual(entry).agentInfo?.status;
      return st === 'permission' || st === 'failed';
    });
    if (otherAttention) countBtn.classList.add('has-attention');
    countBtn.textContent = String(sorted.length);

    const addBtn = doc.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'seam-mobile-pane-add';
    addBtn.setAttribute('aria-label', '横向分割新窗格');
    addBtn.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    addBtn.addEventListener('click', () => {
      this._closeMobilePaneDrawer();
      this.onAction('split', { direction: 'horizontal', paneId: activeEntry.paneId });
    });

    bar.append(pill, countBtn, addBtn);

    const drawer = doc.createElement('div');
    drawer.className = 'seam-mobile-pane-drawer';
    drawer.hidden = !this._mobilePaneDrawerOpen;

    const tabs = doc.createElement('div');
    tabs.className = 'seam-mobile-pane-tabs';
    for (const entry of sorted) {
      const row = doc.createElement('div');
      row.className = 'seam-mobile-pane-row';
      const btn = doc.createElement('button');
      btn.type = 'button';
      const isActive = entry.paneId === this.activePaneId;
      btn.className = 'seam-mobile-pane-tab' + (isActive ? ' is-active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(isActive));
      btn.dataset.paneId = entry.paneId;
      const num = doc.createElement('span');
      num.className = 'pane-num';
      num.textContent = formatNum(entry);
      const name = doc.createElement('span');
      name.className = 'seam-mobile-pane-name';
      name.textContent = entry.titleEl?.textContent || entry.meta?.command || ('窗格 ' + num.textContent);
      const { icoWrap } = buildIconNode(entry);
      if (icoWrap) btn.append(num, icoWrap, name);
      else btn.append(num, name);
      btn.append(createMobilePerfPill(entry.paneId));
      if (entry.el.classList.contains('is-needs-you')) {
        const dot = doc.createElement('span');
        dot.className = 'seam-mobile-pane-dot';
        dot.setAttribute('aria-hidden', 'true');
        btn.append(dot);
      }
      btn.addEventListener('click', () => {
        this._closeMobilePaneDrawer();
        this.selectPane(entry.paneId);
      });

      const rowMenu = doc.createElement('button');
      rowMenu.type = 'button';
      rowMenu.className = 'seam-mobile-pane-row-menu';
      rowMenu.setAttribute('aria-label', '窗格操作');
      rowMenu.innerHTML = PANE_ICONS.more;
      rowMenu.addEventListener('click', (event) => {
        event.stopPropagation();
        this._closeMobilePaneDrawer();
        this._openPaneRailMenu(entry.paneId, { anchor: rowMenu });
      });

      row.append(btn, rowMenu);
      tabs.append(row);
    }
    drawer.append(tabs);

    const toggleDrawer = () => {
      this._mobilePaneDrawerOpen = !this._mobilePaneDrawerOpen;
      drawer.hidden = !this._mobilePaneDrawerOpen;
      currentBtn.setAttribute('aria-expanded', String(this._mobilePaneDrawerOpen));
      countBtn.setAttribute('aria-expanded', String(this._mobilePaneDrawerOpen));
    };
    currentBtn.addEventListener('click', toggleDrawer);
    countBtn.addEventListener('click', toggleDrawer);

    this.mobilePaneBar.replaceChildren(bar, drawer);
    this.global?.PerfTelemetry?.schedulePatch?.(this.stage);
  }

  _layoutTopologyKey() {
    if (this._isMobile()) {
      if (this._isMobileSinglePane()) return 'mobile-single:' + this.activePaneId;
      const firstId = this.activePaneId || this.panes.values().next().value?.paneId || '';
      return 'mobile:' + firstId;
    }
    const modePrefix = this.stageMode + ':' + (this.stageMode === 'cockpit' ? (this.cockpitLayout + ':' + (this._autoSqueezedToDeck ? 'sq' : 'w') + ':') : this.stageMode === 'ribbon' ? (this.ribbonWidthPct + ':') : '');
    if ((this._isSpatialFocusMode() || (this.soloClient && this.zoomed)) && this.activePaneId && this.panes.has(this.activePaneId)) {
      const stageSig = this.stageGroup ? stageGroupTopologyKey(this.stageGroup) : this.activePaneId;
      return modePrefix + 'zoom:' + stageSig + ':' + [...this.panes.keys()].join(',');
    }
    if ((this.stageMode === 'ribbon' || this.stageMode === 'workplane') && this.panes.size > 0) {
      return modePrefix + [...this.panes.keys()].join(',');
    }
    if (this.zoomed && this.activePaneId && this.panes.has(this.activePaneId)) {
      return 'zoom:' + this.activePaneId;
    }
    if (!this.layoutTree) {
      const firstId = this.panes.values().next().value?.paneId || '';
      return 'single:' + firstId;
    }
    const sig = (node) => {
      if (!node) return '';
      if (node.type === 'pane') return this.panes.has(node.paneId) ? ('P:' + node.paneId) : '';
      const children = (node.children || []).map(sig).filter(Boolean);
      if (!children.length) return '';
      return (node.dir === 'col' ? 'C' : 'R') + '(' + children.join(',') + ')';
    };
    return sig(this.layoutTree);
  }

  _branchFlex(child, dir) {
    const metrics = measureLayoutMetrics(child, this.panes, this._cellMetrics(), this._effectiveRailPx());
    return dir === 'col'
      ? (metrics.contentRows + ' 1 ' + metrics.chromeH + 'px')
      : (metrics.contentCols + ' 1 ' + metrics.chromeW + 'px');
  }

  _updateDividerMeta(divider, leftNode, rightNode, meta = null) {
    divider._seamNodes = {
      leftNode,
      rightNode,
      path: Array.isArray(meta?.path) ? meta.path : (divider._seamNodes?.path || null),
      index: Number.isInteger(meta?.index) ? meta.index : (Number.isInteger(divider._seamNodes?.index) ? divider._seamNodes.index : null),
      dir: meta?.dir || divider._seamNodes?.dir || null,
      siblingCount: Number.isInteger(meta?.siblingCount) ? meta.siblingCount : (Number.isInteger(divider._seamNodes?.siblingCount) ? divider._seamNodes.siblingCount : null),
    };
    const leftPane = firstLeafPaneId(leftNode, 'end');
    const rightPane = firstLeafPaneId(rightNode, 'start');
    if (leftPane) divider.dataset.leftPane = leftPane;
    else delete divider.dataset.leftPane;
    if (rightPane) divider.dataset.rightPane = rightPane;
    else delete divider.dataset.rightPane;
  }

  _createDivider(dir, leftNode, rightNode, meta = null) {
    const doc = this.global.document;
    const divider = doc.createElement('div');
    divider.className = 'seam-divider ' + (dir === 'col' ? 'is-h' : 'is-v');
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', dir === 'col' ? 'horizontal' : 'vertical');
    divider.tabIndex = 0;
    divider.dataset.contextZone = 'divider';
    divider.dataset.splitDir = dir === 'col' ? 'col' : 'row';
    this._updateDividerMeta(divider, leftNode, rightNode, meta);
    this._bindDivider(divider, dir);
    return divider;
  }

  _syncTreeInPlace(node, domNode, path = []) {
    if (!node || !domNode) return false;
    if (node.type === 'pane') return domNode.dataset?.paneId === node.paneId;
    if (!domNode.classList?.contains('seam-split')) return false;
    if (!domNode.classList.contains(node.dir === 'col' ? 'is-col' : 'is-row')) return false;
    const rawChildren = node.children || [];
    const activeEntries = [];
    for (let origIdx = 0; origIdx < rawChildren.length; origIdx++) {
      const child = rawChildren[origIdx];
      if (!child) continue;
      if (child.type === 'pane' && !this.panes.has(child.paneId)) continue;
      activeEntries.push({ child, origIdx });
    }
    const branches = [];
    const dividers = [];
    for (const el of domNode.children) {
      if (el.classList?.contains('seam-branch')) branches.push(el);
      else if (el.classList?.contains('seam-divider')) dividers.push(el);
    }
    if (branches.length !== activeEntries.length || dividers.length !== Math.max(0, activeEntries.length - 1)) {
      return false;
    }
    for (let idx = 0; idx < activeEntries.length; idx++) {
      const { child, origIdx } = activeEntries[idx];
      const branch = branches[idx];
      if (!this._draggingDivider) {
        branch.style.flex = this._branchFlex(child, node.dir);
      }
      if (!this._syncTreeInPlace(child, branch.firstElementChild, [...path, origIdx])) return false;
      if (idx < dividers.length) {
        this._updateDividerMeta(dividers[idx], child, activeEntries[idx + 1].child, {
          path,
          index: origIdx,
          dir: node.dir,
          siblingCount: rawChildren.length,
        });
      }
    }
    return true;
  }

  _reconcileNode(node, existingDom, path = []) {
    if (!node) return null;
    if (node.type === 'pane') {
      return this.panes.get(node.paneId)?.el || null;
    }
    const rawChildren = node.children || [];
    const activeEntries = [];
    for (let origIdx = 0; origIdx < rawChildren.length; origIdx++) {
      const child = rawChildren[origIdx];
      if (collectLayoutPaneIds(child, this.panes).size > 0) {
        activeEntries.push({ child, origIdx });
      }
    }
    if (!activeEntries.length) return null;

    const doc = this.global.document;
    const dir = node.dir === 'col' ? 'col' : 'row';
    const splitClass = dir === 'col' ? 'is-col' : 'is-row';
    const reuseSplit = Boolean(existingDom?.classList?.contains('seam-split') && existingDom.classList.contains(splitClass));
    const split = reuseSplit ? existingDom : doc.createElement('div');
    if (!reuseSplit) split.className = 'seam-split ' + splitClass;

    const oldBranches = [];
    if (reuseSplit) {
      for (const el of split.children) {
        if (el.classList?.contains('seam-branch')) {
          oldBranches.push({ el, panes: collectDomPaneIds(el) });
        }
      }
    }

    const usedBranches = new Set();
    const matched = new Array(activeEntries.length).fill(null);

    // Pass 1: exact single-pane leaf match preserves stationary branches in place.
    for (let i = 0; i < activeEntries.length; i++) {
      const { child } = activeEntries[i];
      if (child.type !== 'pane') continue;
      const found = oldBranches.find((item) => !usedBranches.has(item) && item.el.firstElementChild?.dataset?.paneId === child.paneId);
      if (found) {
        usedBranches.add(found);
        matched[i] = found.el;
      }
    }

    // Pass 2: largest subtree pane overlap (with same-dir tiebreaker) preserves newly split containers.
    for (let i = 0; i < activeEntries.length; i++) {
      if (matched[i]) continue;
      const { child } = activeEntries[i];
      const wantPanes = collectLayoutPaneIds(child, this.panes);
      let best = null;
      let bestScore = 0;
      for (const item of oldBranches) {
        if (usedBranches.has(item)) continue;
        let overlap = 0;
        for (const id of wantPanes) {
          if (item.panes.has(id)) overlap++;
        }
        if (overlap === 0) continue;
        const sameSplit = child.type !== 'pane'
          && item.el.firstElementChild?.classList?.contains('seam-split')
          && item.el.firstElementChild?.classList?.contains(child.dir === 'col' ? 'is-col' : 'is-row');
        const score = overlap + (sameSplit ? 0.5 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = item;
        }
      }
      if (best) {
        usedBranches.add(best);
        matched[i] = best.el;
      }
    }

    const branches = [];
    for (let i = 0; i < activeEntries.length; i++) {
      const { child, origIdx } = activeEntries[i];
      const branch = matched[i] || doc.createElement('div');
      if (!matched[i]) branch.className = 'seam-branch';
      if (!this._draggingDivider) {
        branch.style.flex = this._branchFlex(child, dir);
      }
      const childDom = this._reconcileNode(child, branch.firstElementChild, [...path, origIdx]);
      if (childDom && (branch.firstElementChild !== childDom || branch.childElementCount !== 1)) {
        if (childDom.parentElement !== branch) branch.append(childDom);
        for (const extra of [...branch.children]) {
          if (extra !== childDom) extra.remove();
        }
      }
      branches.push(branch);
    }

    const wantDividerClass = dir === 'col' ? 'is-h' : 'is-v';
    const usedDividers = new Set();
    const desiredChildren = [];
    for (let i = 0; i < branches.length; i++) {
      desiredChildren.push(branches[i]);
      if (i < branches.length - 1) {
        const adjacent = reuseSplit ? branches[i].nextElementSibling : null;
        let divider = (adjacent
          && !usedDividers.has(adjacent)
          && adjacent.classList?.contains('seam-divider')
          && adjacent.classList.contains(wantDividerClass))
          ? adjacent
          : null;
        const divMeta = {
          path,
          index: activeEntries[i].origIdx,
          dir,
          siblingCount: rawChildren.length,
        };
        if (divider) {
          usedDividers.add(divider);
          this._updateDividerMeta(divider, activeEntries[i].child, activeEntries[i + 1].child, divMeta);
        } else {
          divider = this._createDivider(dir, activeEntries[i].child, activeEntries[i + 1].child, divMeta);
        }
        desiredChildren.push(divider);
      }
    }

    const desiredSet = new Set(desiredChildren);
    for (const existing of [...split.children]) {
      if (!desiredSet.has(existing)) existing.remove();
    }
    let cursor = split.firstElementChild;
    for (const want of desiredChildren) {
      if (cursor === want) {
        cursor = cursor.nextElementSibling;
      } else {
        split.insertBefore(want, cursor);
      }
    }
    return split;
  }

  _renderTree(opts = {}) {
    const doc = this.global.document;
    const host = this.treeHost;
    const reducedMotion = Boolean(this.global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    const shouldAnimate = Boolean(opts?.animate) && !reducedMotion;
    const nextKey = this._layoutTopologyKey();
    if (nextKey && nextKey === this._treeTopologyKey && host.childElementCount > 0) {
      if (this.stageMode === 'ribbon' && !this._isMobileSinglePane() && focusRibbonPane(host, this.activePaneId, { smooth: shouldAnimate })) {
        if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometry();
        return;
      }
      if (this.stageMode === 'workplane' && !this._isMobileSinglePane() && focusWorkplanePane(host, this.activePaneId)) {
        if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometry();
        return;
      }
    }
    if (!shouldAnimate && nextKey && nextKey === this._treeTopologyKey && host.childElementCount > 0) {
      if (this.stageMode === 'tile' && !this.zoomed && !this._isMobileSinglePane() && this.layoutTree && this._syncTreeInPlace(this.layoutTree, host.firstElementChild)) {
        this._syncJunctions();
        return;
      }
      if ((this.zoomed || this._isMobileSinglePane()) && this.stageMode === 'tile') {
        return;
      }
      if ((this.stageMode === 'cockpit' || this.stageMode === 'deck') && !this._isMobileSinglePane()) {
        const stageIds = this._stagePaneIds();
        const allConnected = stageIds.length > 0 && stageIds.every((id) => {
          const entry = this.panes.get(id);
          return entry?.el?.isConnected && (host.querySelector('.seam-cockpit-stage')?.contains(entry.el) || host.querySelector('.seam-deck-front')?.contains(entry.el));
        });
        if (allConnected) {
          this._refreshSpatialCards({ deferDuringFlip: true });
          return;
        }
      }
    }
    this._resetResizeGuard();

    const preRenderScroll = new Map();
    for (const entry of this.panes.values()) {
      if (entry.isRich || !entry.term) continue;
      const connected = Boolean(entry.el?.isConnected);
      const anchor = (connected && entry.everHydrated && !entry.restoring && !this._hasValidLockedScrollAnchor(entry))
        ? captureTerminalScrollAnchor(entry.term)
        : null;
      preRenderScroll.set(entry.paneId, { connected, anchor });
    }
    try {
      const hadFocus = Boolean(
        doc.activeElement
        && host.contains(doc.activeElement)
        && (!this._isMobile() || doc.documentElement?.classList?.contains('mobile-keyboard-open')),
      );
      const activeEntry = this.activePaneId ? this.panes.get(this.activePaneId) : null;
      const isSpatialCapable = !this._isMobile() && this.panes.size > 0;
      const willAnimateSpatialStage = Boolean(
        shouldAnimate && isSpatialCapable && (this._isSpatialFocusMode() || (this.soloClient && this.zoomed)),
      );
      const flipGen = (this._spatialFlipGen = (this._spatialFlipGen || 0) + 1);
      flushActiveFlipAnimations(host, { keepTransitioning: willAnimateSpatialStage });
      flushStageGhosts(host);
      if (!willAnimateSpatialStage) {
        this._flushDeferredFlipSnapshots();
      }
      const beforeRects = shouldAnimate ? captureFlipRects(host, { reducedMotion }) : null;
      const outgoingGhost = shouldAnimate ? captureOutgoingStageGhost(host, {
        reducedMotion,
        nativeMode: this.nativeTerminal,
        nativeTransitions: this.nativeTransitions,
        preserveRealStage: !this.nativeTerminal,
        getPaneLines: (id) => this._extractPaneViewportLines(id),
      }) : null;

      const getStatus = (entry) => resolvePaneStatus(this.global, this.target.serverId, entry.paneId, entry.meta);
      const getStatusMeta = (entry) => {
        const info = this._resolvePaneAgentVisual(entry).agentInfo;
        const staleDone = Boolean(info?.status === 'done' && !info?.unread && info?.updatedAt && Date.now() - info.updatedAt > 30 * 60 * 1000);
        return {
          interactiveKind: info?.interactiveKind || '',
          unread: Boolean(info?.unread),
          staleDone,
        };
      };

      if (isSpatialCapable && (this._isSpatialFocusMode() || (this.soloClient && this.zoomed))) {
        const targetEntry = activeEntry || this.panes.values().next().value;
        if (targetEntry) {
          this._clearJunctions();
          this._clearWingPointerGuard({ flush: false });
          if (this._deferredCardRefreshTimer != null) {
            this.global.clearTimeout(this._deferredCardRefreshTimer);
            this._deferredCardRefreshTimer = null;
          }
          const renderOpts = this._buildSpatialRenderOpts({ targetEntry, getStatus, immediateOrder: Boolean(opts?.immediateOrder) });
          const useDeck = this.stageMode === 'deck' || this._autoSqueezedToDeck;
          if (useDeck) {
            renderDeckView(renderOpts);
          } else {
            renderCockpitView({ ...renderOpts, _skipWingFlip: Boolean(shouldAnimate) });
          }
          if (shouldAnimate) {
            this._spatialFlipUntil = Date.now() + (this.nativeTerminal && this.nativeTransitions ? 360 : 340);
          }
          const exitingPaneIds = (!this.nativeTerminal && outgoingGhost?.realStageNodes?.length)
            ? new Set(outgoingGhost.stagePaneIds)
            : null;
          this._syncDisconnectedPaneWebgl(exitingPaneIds);
          for (const pid of this._stagePaneIds()) {
            const staged = this.panes.get(pid);
            if (staged) {
              this._ensurePaneRenderer(staged, staged.meta);
              this._restorePaneWebglIfRetained(staged);
            }
          }
          // Focus before playFlip prepends outgoingGhost so WebKit shares one layout pass with playFlip reads.
          if ((hadFocus || opts?.focusStage) && !targetEntry.isRich && targetEntry.term?.textarea && doc.activeElement !== targetEntry.term.textarea) {
            targetEntry.term.focus();
          }
          this._treeTopologyKey = nextKey;
          let syncedNativeWithTransition = false;
          if (beforeRects && this.nativeTerminal && this.nativeTransitions && !this.parked && this.visible) {
            const transition = computeNativeStageTransition(host, beforeRects, {
              reducedMotion,
              nativeTransitions: true,
              outgoingGhost,
            });
            if (transition) {
              const until = Date.now() + transition.durationMs + 80;
              for (const pid of this._stagePaneIds()) {
                const staged = this.panes.get(pid);
                if (staged?.nativePlaceholder?.isConnected) {
                  const r = staged.nativePlaceholder.getBoundingClientRect?.();
                  if (r && r.width > 0 && r.height > 0) {
                    staged.nativePlaceholder._flipRestBox = {
                      box: { x: r.left, y: r.top, width: r.width, height: r.height },
                      until,
                    };
                  }
                }
              }
              this._syncNativeGeometry({ transition });
              syncedNativeWithTransition = true;
            }
          }
          if (beforeRects) {
            let flipSync = true;
            playFlip(host, beforeRects, {
              reducedMotion,
              activePaneId: targetEntry.paneId,
              nativeMode: this.nativeTerminal,
              nativeTransitions: this.nativeTransitions,
              outgoingGhost,
              onOutgoingDone: () => {
                if (this.disposed || this._spatialFlipGen !== flipGen) return;
                this._syncDisconnectedPaneWebgl();
              },
              onDone: () => {
                if (this.disposed || this._spatialFlipGen !== flipGen) return;
                this._spatialFlipUntil = 0;
                this._flushDeferredFlipSnapshots({ deferOffstage: true });
                if (this._webglAttachHandle != null) {
                  if (flipSync) {
                    this._cancelWebglAttach();
                    const active = this.activePaneId && this.panes.get(this.activePaneId);
                    if (active && active.body?.isConnected) this._attachWebglAddon(active);
                    this._scheduleWebglAddons();
                  } else {
                    this._scheduleWebglAddons({ forceReschedule: true });
                  }
                }
                if (this._windowSlideAnim && typeof this._windowSlideAnim.cancel === 'function') {
      this._windowSlideAnim.cancel();
      this._windowSlideAnim = null;
    }
    this._clearNativeFlipRestBoxes({ cancelAnimations: false });
                if (this.nativeTerminal && !this.parked && this.visible) {
                  this._scheduleNativeGeometry();
                } else if (!flipSync && !this.parked && this.visible) {
                  for (const pid of this._stagePaneIds()) {
                    this._syncVisiblePaneRenderer(this.panes.get(pid));
                  }
                  if (!this._draggingDivider && this.status === 'live') {
                    this.fit();
                  }
                }
              },
            });
            flipSync = false;
          } else {
            this._spatialFlipUntil = 0;
            host.classList?.remove('is-stage-transitioning');
            this._flushDeferredFlipSnapshots();
            this._syncDisconnectedPaneWebgl();
          }
          if (this.nativeTerminal && !this.parked && this.visible && !syncedNativeWithTransition) this._syncNativeGeometryOrPendingWindowEnter();
          if (hadFocus && !targetEntry.isRich && doc.activeElement !== targetEntry.term?.textarea) targetEntry.term?.focus();
          return;
        }
      }

      if (isSpatialCapable && this.stageMode === 'ribbon') {
        this._clearJunctions();
        const entries = [...this.panes.values()];
        renderRibbonView({
          doc, host, entries, activePaneId: this.activePaneId, ribbonWidthPct: this.ribbonWidthPct,
          nativeMode: this.nativeTerminal, getStatus, getStatusMeta, onSelect: (paneId) => this.selectPane(paneId),
          onAddPane: (opts) => this._requestAddPane(opts),
        });
        entries.forEach((e) => {
          this._ensurePaneRenderer(e, e.meta);
          this._restorePaneWebglIfRetained(e);
        });
        this._treeTopologyKey = nextKey;
        if (beforeRects) playFlip(host, beforeRects, { reducedMotion, activePaneId: this.activePaneId, nativeMode: this.nativeTerminal, outgoingGhost });
        if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometryOrPendingWindowEnter();
        return;
      }

      if (!this._isMobile() && this.stageMode === 'workplane' && this.panes.size > 0) {
        this._clearJunctions();
        const targetEntry = activeEntry || this.panes.values().next().value;
        const spatialOpts = this._buildSpatialRenderOpts({ targetEntry, getStatus });
        renderWorkplaneView({
          ...spatialOpts,
          doc, host, entries: [...this.panes.values()], activePaneId: this.activePaneId,
          workplaneState: this.workplaneState, getStatus,
          onAddPane: (opts) => this._requestAddPane(opts),
          onZoomPane: (paneId) => { this.selectPane(paneId); this.setStageMode('cockpit'); },
          onClosePane: (paneId) => this._requestCloseCollapsedPane(paneId),
          onZoomChange: (z) => this.setWorkplaneZoom(z),
          onReset: () => this.resetWorkplaneView(),
        });
        this._syncDisconnectedPaneWebgl();
        this._treeTopologyKey = nextKey;
        if (beforeRects) playFlip(host, beforeRects, { reducedMotion, activePaneId: this.activePaneId, nativeMode: this.nativeTerminal, outgoingGhost });
        if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometryOrPendingWindowEnter();
        return;
      }

      cancelWorkplaneDrag(this.treeHost);

      for (const entry of this.panes.values()) {
        entry.el.dataset.flipId = 'seam-pane-' + entry.paneId;
        entry.el.dataset.flipRole = 'tile';
      }

      if ((this.zoomed || this._isMobileSinglePane()) && this.activePaneId && this.panes.has(this.activePaneId)) {
        const entry = this.panes.get(this.activePaneId);
        const existingWrap = host.firstElementChild;
        if (!(existingWrap?.classList?.contains('seam-split') && existingWrap.firstElementChild === entry.el && existingWrap.childElementCount === 1 && host.childElementCount === 1)) {
          const wrap = doc.createElement('div');
          wrap.className = 'seam-split is-row';
          wrap.append(entry.el);
          host.replaceChildren(wrap);
        }
        this._syncDisconnectedPaneWebgl();
        this._ensurePaneRenderer(entry, entry.meta);
        this._restorePaneWebglIfRetained(entry);
        this._treeTopologyKey = nextKey;
        if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometryOrPendingWindowEnter();
        if (hadFocus && !entry.isRich && doc.activeElement !== entry.term?.textarea) entry.term?.focus();
        return;
      }

      const rootNode = this.layoutTree
        ? this._reconcileNode(this.layoutTree, host.firstElementChild)
        : (this.panes.values().next().value?.el || null);
      if (!rootNode) {
        if (host.childElementCount > 0) host.replaceChildren();
      } else if (host.firstElementChild !== rootNode || host.childElementCount !== 1) {
        if (rootNode.parentElement !== host) host.append(rootNode);
        for (const extra of [...host.children]) {
          if (extra !== rootNode) extra.remove();
        }
      }
      this._syncDisconnectedPaneWebgl();
      for (const entry of this.panes.values()) {
        if (entry.body.isConnected && !entry.isRich) {
          if (!entry.opened) this._ensurePaneRenderer(entry, entry.meta);
          this._restorePaneWebglIfRetained(entry);
        }
      }
      this._treeTopologyKey = nextKey;
      this._syncChromelessState();
      this._syncJunctions();
      if (beforeRects) playFlip(host, beforeRects, { reducedMotion, activePaneId: this.activePaneId, nativeMode: this.nativeTerminal, outgoingGhost });
      if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometryOrPendingWindowEnter();
      if (hadFocus && this.activePaneId) {
        const activeEntry2 = this.panes.get(this.activePaneId);
        if (activeEntry2 && !activeEntry2.isRich && doc.activeElement !== activeEntry2.term?.textarea) activeEntry2.term?.focus();
      }
    } finally {
      this._finalizeTreeScroll(preRenderScroll);
      this.global?.PerfTelemetry?.schedulePatch?.(this.stage);
    }
  }

  _buildAxisDragState(seg, cell) {
    const dir = seg.dir;
    const seamNodes = seg.divider?._seamNodes || {};
    const curLeft = seamNodes.leftNode || seg.leftNode;
    const curRight = seamNodes.rightNode || seg.rightNode;
    const path = Array.isArray(seg.path) ? seg.path : (Array.isArray(seamNodes.path) ? seamNodes.path : null);
    const index = Number.isInteger(seg.index) ? seg.index : (Number.isInteger(seamNodes.index) ? seamNodes.index : null);
    const siblingCount = Number.isInteger(seg.siblingCount)
      ? seg.siblingCount
      : (Number.isInteger(seamNodes.siblingCount) ? seamNodes.siblingCount : null);
    const leftPaneId = firstLeafPaneId(curLeft, 'end');
    if (!leftPaneId) return null;
    const railPx = this._effectiveRailPx();
    const leftMetrics = measureLayoutMetrics(curLeft, this.panes, cell, railPx);
    const rightMetrics = measureLayoutMetrics(curRight, this.panes, cell, railPx);
    const startLeftUnits = dir === 'row' ? leftMetrics.contentCols : leftMetrics.contentRows;
    const startRightUnits = dir === 'row' ? rightMetrics.contentCols : rightMetrics.contentRows;
    const leftChromePx = dir === 'row' ? leftMetrics.chromeW : leftMetrics.chromeH;
    const rightChromePx = dir === 'row' ? rightMetrics.chromeW : rightMetrics.chromeH;
    const rightBranch = seg.rightBranch || (seg.divider?.nextElementSibling?.classList?.contains('seam-branch') ? seg.divider.nextElementSibling : null);

    const leftLayoutSize = (dir === 'row' ? curLeft?.width : curLeft?.height) || startLeftUnits;
    const rightLayoutSize = (dir === 'row' ? curRight?.width : curRight?.height) || startRightUnits;
    const leftMinLayout = minLayoutSpan(curLeft, dir, this.panes);
    const rightMinLayout = minLayoutSpan(curRight, dir, this.panes);
    let minDelta = Math.min(0, leftMinLayout - leftLayoutSize);
    let maxDelta = Math.max(0, rightLayoutSize - rightMinLayout);

    let legacyTarget = null;
    const directLeft = findDirectAxisLeaf(curLeft, dir, 'end');
    if (directLeft) {
      const lm = this.panes.get(directLeft)?.meta;
      const raw = dir === 'row' ? lm?.width : lm?.height;
      legacyTarget = {
        paneId: directLeft,
        sign: 1,
        startUnits: Number.isInteger(raw) && raw >= 2 ? raw : startLeftUnits,
      };
    } else if (index !== null && siblingCount !== null && index === siblingCount - 2) {
      const directRight = findDirectAxisLeaf(curRight, dir, 'start');
      if (directRight) {
        const rm = this.panes.get(directRight)?.meta;
        const raw = dir === 'row' ? rm?.width : rm?.height;
        legacyTarget = {
          paneId: directRight,
          sign: -1,
          startUnits: Number.isInteger(raw) && raw >= 2 ? raw : startRightUnits,
        };
      }
    }
    if (!legacyTarget) {
      const lm = this.panes.get(leftPaneId)?.meta;
      const raw = dir === 'row' ? lm?.width : lm?.height;
      legacyTarget = {
        paneId: leftPaneId,
        sign: 1,
        startUnits: Number.isInteger(raw) && raw >= 2 ? raw : startLeftUnits,
      };
    }
    if (!this._resizeSplitsSupported) {
      if (legacyTarget.sign > 0) minDelta = Math.max(minDelta, 2 - legacyTarget.startUnits);
      else maxDelta = Math.min(maxDelta, legacyTarget.startUnits - 2);
      if (minDelta > maxDelta) {
        minDelta = 0;
        maxDelta = 0;
      }
    }

    const fallbackStep = Math.max(4, dir === 'row' ? cell.width : cell.height);
    let stepPx = fallbackStep;
    const lRect = seg.leftBranch?.getBoundingClientRect?.();
    const rRect = rightBranch?.getBoundingClientRect?.();
    const lPx = dir === 'row' ? lRect?.width : lRect?.height;
    const rPx = dir === 'row' ? rRect?.width : rRect?.height;
    const totalUnits = startLeftUnits + startRightUnits;
    if (Number.isFinite(lPx) && lPx > 0 && Number.isFinite(rPx) && rPx > 0 && totalUnits > 0) {
      const freePx = (lPx - leftChromePx) + (rPx - rightChromePx);
      if (freePx > totalUnits * 2) {
        stepPx = Math.max(2, freePx / totalUnits);
      }
    }

    return {
      dir,
      path,
      index,
      leftPaneId,
      legacyTarget,
      leftBranch: seg.leftBranch,
      rightBranch,
      startLeftUnits,
      startRightUnits,
      leftChromePx,
      rightChromePx,
      leafStartUnits: legacyTarget.startUnits,
      stepPx,
      minDelta,
      maxDelta,
    };
  }

  _previewAxisDelta(state, clampedDelta) {
    state.leftBranch.style.flex = Math.max(1, state.startLeftUnits + clampedDelta) + ' 1 ' + state.leftChromePx + 'px';
    if (state.rightBranch) {
      state.rightBranch.style.flex = Math.max(1, state.startRightUnits - clampedDelta) + ' 1 ' + state.rightChromePx + 'px';
    }
    return clampedDelta;
  }

  _startAxisDrag(event, targetEl, { cursorClass, activeDividers = [], onMove, onFinish }) {
    this._activeDragCleanup?.(false);
    let ended = false;
    const activePointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
    if (activePointerId !== null) {
      try { targetEl.setPointerCapture?.(activePointerId); } catch { /* noop */ }
    }
    this._draggingDivider = true;
    this._clearNativeFlipRestBoxes({ cancelAnimations: true });
    targetEl.classList.add('is-dragging');
    for (const div of activeDividers) div.classList.add('is-dragging');
    this.stage.classList.add('is-dragging-divider', cursorClass);
    this._syncNativeGeometry();

    const matchesPointer = (ev) => (
      activePointerId === null
      || typeof ev?.pointerId !== 'number'
      || ev.pointerId === activePointerId
    );

    const handleMove = (moveEvent) => {
      if (!ended && matchesPointer(moveEvent)) {
        onMove(moveEvent);
        this._scheduleNativeGeometry();
      }
    };

    const finish = (commit, upEvent = null) => {
      if (ended) return;
      ended = true;
      if (this._activeDragCleanup === finish) this._activeDragCleanup = null;
      this.global.removeEventListener('pointermove', handleMove, true);
      this.global.removeEventListener('pointerup', onUp, true);
      this.global.removeEventListener('pointercancel', onCancel, true);
      this.global.removeEventListener('blur', onBlur);
      this.global.removeEventListener('keydown', onKeyDown, true);
      targetEl.removeEventListener('lostpointercapture', onLostCapture);
      if (activePointerId !== null) {
        try {
          if (targetEl.hasPointerCapture?.(activePointerId)) targetEl.releasePointerCapture?.(activePointerId);
        } catch { /* noop */ }
      }
      this._draggingDivider = false;
      targetEl.classList.remove('is-dragging');
      for (const div of activeDividers) div.classList.remove('is-dragging', 'is-junction-hover');
      this.stage.classList.remove('is-dragging-divider', cursorClass);

      const didCommit = onFinish(commit, upEvent);
      if (didCommit) {
        if (this._dragCommitGuardTimer != null) this.global.clearTimeout(this._dragCommitGuardTimer);
        this._dragCommitGuardTimer = this.global.setTimeout(() => {
          this._dragCommitGuardTimer = null;
          if (!this.disposed && !this._draggingDivider && this.layoutTree && this.treeHost.firstElementChild) {
            this._syncTreeInPlace(this.layoutTree, this.treeHost.firstElementChild);
            this._syncJunctions();
            this._scheduleNativeGeometry();
          }
        }, 1500);
      } else if (this.layoutTree && this.treeHost.firstElementChild) {
        this._syncTreeInPlace(this.layoutTree, this.treeHost.firstElementChild);
        this._syncJunctions();
      }
      this._scheduleNativeGeometry();
    };

    const onUp = (upEvent) => { if (matchesPointer(upEvent)) finish(true, upEvent); };
    const onCancel = (cancelEvent) => { if (matchesPointer(cancelEvent)) finish(false, null); };
    const onBlur = () => finish(false, null);
    const onKeyDown = (keyEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault?.();
        finish(false, null);
      }
    };
    const onLostCapture = () => {
      if (targetEl.isConnected && !this.disposed) finish(true, null);
      else finish(false, null);
    };
    this._activeDragCleanup = finish;
    this.global.addEventListener('pointermove', handleMove, true);
    this.global.addEventListener('pointerup', onUp, true);
    this.global.addEventListener('pointercancel', onCancel, true);
    this.global.addEventListener('blur', onBlur);
    this.global.addEventListener('keydown', onKeyDown, true);
    targetEl.addEventListener('lostpointercapture', onLostCapture);
  }

  _stageBranchAtPath(path) {
    let cur = this.stageGroup;
    for (const idx of path || []) {
      if (!cur || cur.type !== 'split') return null;
      cur = cur.children?.[idx];
    }
    return cur?.type === 'split' ? cur : null;
  }

  _renderStageNode(node, doc = this.global.document, path = []) {
    if (!node) return null;
    if (node.type === 'pane') {
      const entry = this.panes.get(node.paneId);
      if (!entry) return null;
      entry.el.dataset.flipId = 'seam-pane-' + entry.paneId;
      entry.el.dataset.flipRole = 'stage';
      entry.el.style.flex = '1 1 0';
      return entry.el;
    }
    if (node.type === 'split' && Array.isArray(node.children) && node.children.length) {
      if (node.children.length === 1) return this._renderStageNode(node.children[0], doc, path);
      const split = doc.createElement('div');
      split.className = 'seam-split ' + (node.dir === 'col' ? 'is-col' : 'is-row') + ' is-stage-split';
      split.dataset.stageSplitPath = path.join('.');
      const ratios = normalizeRatios(node.ratios, node.children.length);
      for (let i = 0; i < node.children.length; i++) {
        const childEl = this._renderStageNode(node.children[i], doc, [...path, i]);
        if (!childEl) continue;
        const wrap = doc.createElement('div');
        wrap.className = 'seam-branch is-stage-branch';
        wrap.style.flex = (ratios[i] || (1 / node.children.length)) + ' 1 0px';
        wrap.append(childEl);
        if (split.childElementCount > 0) {
          const divider = doc.createElement('div');
          divider.className = 'seam-divider ' + (node.dir === 'col' ? 'is-h' : 'is-v') + ' is-stage-divider seam-stage-divider';
          divider.setAttribute('role', 'separator');
          divider.setAttribute('aria-orientation', node.dir === 'col' ? 'horizontal' : 'vertical');
          divider.tabIndex = 0;
          divider.dataset.splitDir = node.dir === 'col' ? 'col' : 'row';
          divider.dataset.stageSplitPath = path.join('.');
          divider.dataset.dividerIndex = String(i - 1);
          this._bindStageDivider(divider, split, path, i - 1, node.dir);
          split.append(divider);
        }
        split.append(wrap);
      }
      if (split.childElementCount === 1) {
        return split.firstElementChild.firstElementChild || split.firstElementChild;
      }
      return split;
    }
    return null;
  }

  _syncStageSplitRatios(splitEl, path) {
    if (!splitEl || !this.stageGroup) return;
    const branchNode = this._stageBranchAtPath(path);
    if (!branchNode) return;
    const ratios = normalizeRatios(branchNode.ratios, branchNode.children.length);
    const branchEls = [...splitEl.children].filter((c) => c.classList?.contains('seam-branch'));
    branchEls.forEach((el, idx) => {
      const ratio = ratios[idx];
      if (Number.isFinite(ratio)) el.style.flex = ratio + ' 1 0px';
    });
  }

  _bindStageDivider(divider, splitEl, path, dividerIndex, dir) {
    divider.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.stageGroup = equalizeStageGroupBranch(this.stageGroup, path);
      this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
      this._syncStageSplitRatios(splitEl, path);
      if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometry();
      this.fit();
      this._notifyStageView({ persist: true });
    });
    divider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.stageGroup) return;
      const leftBranch = divider.previousElementSibling?.classList?.contains('seam-branch') ? divider.previousElementSibling : null;
      const rightBranch = divider.nextElementSibling?.classList?.contains('seam-branch') ? divider.nextElementSibling : null;
      if (!leftBranch || !rightBranch) return;
      const leftRect = leftBranch.getBoundingClientRect?.();
      const rightRect = rightBranch.getBoundingClientRect?.();
      const totalPx = dir === 'row'
        ? ((leftRect?.width || 0) + (rightRect?.width || 0))
        : ((leftRect?.height || 0) + (rightRect?.height || 0));
      if (!totalPx || totalPx < 20) return;
      event.preventDefault();
      const prevGroup = this.stageGroup;
      const startPos = dir === 'row' ? event.clientX : event.clientY;
      const branchNode = this._stageBranchAtPath(path);
      const initRatios = branchNode ? normalizeRatios(branchNode.ratios, branchNode.children.length) : [];
      const pairSum = Math.max(0.16, (initRatios[dividerIndex] || 0.5) + (initRatios[dividerIndex + 1] || 0.5));
      const bubble = createRatioBubble(this.global.document);
      const initialShare = (initRatios[dividerIndex] || (pairSum / 2)) / pairSum;
      bubble.update(event.clientX, event.clientY, initialShare);

      const applyRatioAt = (clientPos) => {
        const deltaRatio = ((clientPos - startPos) / totalPx) * pairSum;
        this.stageGroup = resizeStageGroupDivider(prevGroup, path, dividerIndex, deltaRatio);
        this._syncStageSplitRatios(splitEl, path);
        const updatedBranch = this._stageBranchAtPath(path);
        const updatedRatios = updatedBranch ? normalizeRatios(updatedBranch.ratios, updatedBranch.children.length) : initRatios;
        return (updatedRatios[dividerIndex] || (pairSum / 2)) / pairSum;
      };

      this._startAxisDrag(event, divider, {
        cursorClass: dir === 'col' ? 'is-dragging-h' : 'is-dragging-v',
        onMove: (moveEvent) => {
          const pos = dir === 'row' ? moveEvent.clientX : moveEvent.clientY;
          const share = applyRatioAt(pos);
          bubble.update(moveEvent.clientX, moveEvent.clientY, share);
        },
        onFinish: (commit, upEvent) => {
          bubble.remove();
          if (!commit) {
            this.stageGroup = prevGroup;
            this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
            this._syncStageSplitRatios(splitEl, path);
            return false;
          }
          if (upEvent) {
            applyRatioAt(dir === 'row' ? upEvent.clientX : upEvent.clientY);
          }
          this._syncActiveStageGroupEntry({ activePaneId: this.activePaneId });
          if (this.nativeTerminal && !this.parked && this.visible) this._syncNativeGeometry();
          this.fit();
          this._notifyStageView({ persist: true });
          return false;
        },
      });
    });
  }

  _bindDivider(divider, dir, leftNode = null, rightNode = null) {
    if (leftNode || rightNode) this._updateDividerMeta(divider, leftNode, rightNode);
    divider.addEventListener('dblclick', (event) => {
      event.preventDefault();
      this.onAction('equalize', { layout: dir === 'col' ? 'even-vertical' : 'even-horizontal' });
    });
    divider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.sizeLease !== 'owner') return;
      const leftBranch = divider.previousElementSibling?.classList?.contains('seam-branch') ? divider.previousElementSibling : null;
      if (!leftBranch) return;
      const cell = this._cellMetrics();
      const nodes = divider._seamNodes || { leftNode, rightNode };
      const state = this._buildAxisDragState({
        dir,
        divider,
        leftBranch,
        leftNode: nodes.leftNode,
        rightNode: nodes.rightNode,
        path: nodes.path,
        index: nodes.index,
        siblingCount: nodes.siblingCount,
      }, cell);
      if (!state) return;
      event.preventDefault();

      const startPos = dir === 'row' ? event.clientX : event.clientY;
      const stepPx = state.stepPx || Math.max(4, dir === 'row' ? cell.width : cell.height);
      let pendingDelta = 0;

      const clampDelta = (clientPos) => {
        const raw = Number.isFinite(clientPos) ? Math.round((clientPos - startPos) / stepPx) : 0;
        return Math.max(state.minDelta, Math.min(state.maxDelta, raw));
      };

      const totalUnits = Math.max(2, (state.startLeftUnits || 1) + (state.startRightUnits || 1));
      const bubble = createRatioBubble(this.global.document);
      bubble.update(event.clientX, event.clientY, (state.startLeftUnits || 1) / totalUnits);

      this._startAxisDrag(event, divider, {
        cursorClass: dir === 'col' ? 'is-dragging-h' : 'is-dragging-v',
        onMove: (moveEvent) => {
          pendingDelta = clampDelta(dir === 'row' ? moveEvent.clientX : moveEvent.clientY);
          this._previewAxisDelta(state, pendingDelta);
          bubble.update(moveEvent.clientX, moveEvent.clientY, Math.max(1, (state.startLeftUnits || 1) + pendingDelta) / totalUnits);
        },
        onFinish: (commit, upEvent) => {
          bubble.remove();
          if (!commit) return false;
          const clientPos = upEvent ? (dir === 'row' ? upEvent.clientX : upEvent.clientY) : NaN;
          const delta = Number.isFinite(clientPos) ? clampDelta(clientPos) : pendingDelta;
          if (delta === 0) return false;
          if (this._resizeSplitsSupported && Array.isArray(state.path) && Number.isInteger(state.index)) {
            return this._send({
              type: 'resize-splits',
              layoutSig: layoutTreeTopologySignature(this.layoutTree),
              adjustments: [{ path: state.path, index: state.index, dir, delta }],
            });
          }
          const target = state.legacyTarget;
          if (!target) return false;
          return this._send({
            type: 'resize-pane-size',
            paneId: target.paneId,
            ...(dir === 'row'
              ? { cols: target.startUnits + target.sign * delta }
              : { rows: target.startUnits + target.sign * delta }),
          });
        },
      });
    });
  }

  _clearJunctions() {
    while (this._junctionCleanups.length) {
      const cleanup = this._junctionCleanups.pop();
      try { cleanup(); } catch { /* noop */ }
    }
    for (const old of this.treeHost.querySelectorAll('.seam-junction')) old.remove();
  }

  _syncJunctions() {
    if (this._draggingDivider) return;
    this._clearJunctions();
    if (this.zoomed || !this.layoutTree || !this.treeHost.firstElementChild) return;
    const segments = collectDividerSegments(this.layoutTree, this.treeHost.firstElementChild, this.panes);
    const junctions = findLayoutJunctions(segments);
    const doc = this.global.document;
    for (const junction of junctions) {
      const handle = doc.createElement('div');
      handle.className = 'seam-junction is-anchor-' + junction.anchor.side;
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-label', '同时调整交界处分窗大小');
      handle.dataset.contextZone = 'divider';
      handle.dataset.junctionKind = junction.vSegments.length + junction.hSegments.length >= 3 ? 'cross' : 't';
      handle.dataset.junctionX = String(junction.x);
      handle.dataset.junctionY = String(junction.y);
      junction.anchor.divider.append(handle);
      this._bindJunction(handle, junction);
    }
  }

  _bindJunction(handle, junction) {
    const allDividers = [...new Set([...junction.vSegments.map((s) => s.divider), ...junction.hSegments.map((s) => s.divider)])];
    const hoveredDividers = new Set();
    const setHover = (hovered) => {
      for (const div of allDividers) div.classList.toggle('is-junction-hover', hovered);
    };
    const syncSeamHover = () => {
      handle.classList.toggle('is-seam-hover', hoveredDividers.size > 0);
    };
    for (const div of allDividers) {
      const onDividerEnter = () => {
        hoveredDividers.add(div);
        syncSeamHover();
      };
      const onDividerLeave = () => {
        hoveredDividers.delete(div);
        syncSeamHover();
      };
      div.addEventListener('pointerenter', onDividerEnter);
      div.addEventListener('pointerleave', onDividerLeave);
      this._junctionCleanups.push(() => {
        div.removeEventListener('pointerenter', onDividerEnter);
        div.removeEventListener('pointerleave', onDividerLeave);
        div.classList.remove('is-junction-hover');
      });
    }
    handle.addEventListener('pointerenter', () => setHover(true));
    handle.addEventListener('pointerleave', () => { if (!handle.classList.contains('is-dragging')) setHover(false); });
    handle.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onAction('equalize', { layout: 'tiled' });
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.sizeLease !== 'owner') return;
      event.preventDefault();
      event.stopPropagation();
      const cell = this._cellMetrics();
      const vStates = junction.vSegments.map((seg) => this._buildAxisDragState(seg, cell)).filter(Boolean);
      const hStates = junction.hSegments.map((seg) => this._buildAxisDragState(seg, cell)).filter(Boolean);
      if (!vStates.length || !hStates.length) return;

      const boundAxis = (states) => {
        const min = Math.max(...states.map((s) => s.minDelta));
        const max = Math.min(...states.map((s) => s.maxDelta));
        return min <= max ? [min, max] : [0, 0];
      };
      const meanStep = (states, fallback) => {
        const valid = states.map((s) => s.stepPx).filter((n) => Number.isFinite(n) && n > 0);
        if (!valid.length) return fallback;
        return valid.reduce((sum, n) => sum + n, 0) / valid.length;
      };
      const [minDeltaX, maxDeltaX] = boundAxis(vStates);
      const [minDeltaY, maxDeltaY] = boundAxis(hStates);
      const startX = event.clientX;
      const startY = event.clientY;
      const stepX = meanStep(vStates, Math.max(4, cell.width));
      const stepY = meanStep(hStates, Math.max(4, cell.height));
      let pendingDX = 0;
      let pendingDY = 0;

      const clampX = (clientX) => Math.max(minDeltaX, Math.min(maxDeltaX, Number.isFinite(clientX) ? Math.round((clientX - startX) / stepX) : 0));
      const clampY = (clientY) => Math.max(minDeltaY, Math.min(maxDeltaY, Number.isFinite(clientY) ? Math.round((clientY - startY) / stepY) : 0));

      this._startAxisDrag(event, handle, {
        cursorClass: 'is-dragging-xy',
        activeDividers: allDividers,
        onMove: (moveEvent) => {
          pendingDX = clampX(moveEvent.clientX);
          pendingDY = clampY(moveEvent.clientY);
          for (const st of vStates) this._previewAxisDelta(st, pendingDX);
          for (const st of hStates) this._previewAxisDelta(st, pendingDY);
        },
        onFinish: (commit, upEvent) => {
          hoveredDividers.clear();
          handle.classList.remove('is-seam-hover');
          if (!commit) return false;
          const dx = upEvent && Number.isFinite(upEvent.clientX) ? clampX(upEvent.clientX) : pendingDX;
          const dy = upEvent && Number.isFinite(upEvent.clientY) ? clampY(upEvent.clientY) : pendingDY;
          if (this._resizeSplitsSupported) {
            const adjustments = [];
            const seen = new Set();
            const pushAdj = (st, delta) => {
              if (!delta || !Array.isArray(st.path) || !Number.isInteger(st.index)) return;
              const key = st.path.join('.') + ':' + st.index;
              if (seen.has(key)) return;
              seen.add(key);
              adjustments.push({ path: st.path, index: st.index, dir: st.dir, delta });
            };
            if (dx !== 0) for (const st of vStates) pushAdj(st, dx);
            if (dy !== 0) for (const st of hStates) pushAdj(st, dy);
            if (adjustments.length > 0) {
              return this._send({
                type: 'resize-splits',
                layoutSig: layoutTreeTopologySignature(this.layoutTree),
                adjustments,
              });
            }
            return false;
          }
          const byPane = new Map();
          if (dx !== 0) {
            for (const st of vStates) {
              const target = st.legacyTarget;
              if (!target) continue;
              const prev = byPane.get(target.paneId) || { paneId: target.paneId };
              prev.cols = target.startUnits + target.sign * dx;
              byPane.set(target.paneId, prev);
            }
          }
          if (dy !== 0) {
            for (const st of hStates) {
              const target = st.legacyTarget;
              if (!target) continue;
              const prev = byPane.get(target.paneId) || { paneId: target.paneId };
              prev.rows = target.startUnits + target.sign * dy;
              byPane.set(target.paneId, prev);
            }
          }
          const resizes = [...byPane.values()];
          if (resizes.length === 1) {
            return this._send({ type: 'resize-pane-size', ...resizes[0] });
          }
          if (resizes.length > 1) {
            return this._send({ type: 'resize-pane-batch', resizes });
          }
          return false;
        },
      });
    });
  }

  _buildMoveToWindowMenuItem({ paneId, paneIds = null, groupId = null, stageGroup = null } = {}) {
    const serverId = this.target?.serverId;
    const workspace = this.global?.Store?.getState?.()?.entities?.workspaceByServerId?.[serverId]
      || this.global?.AppShell?.workspace?.(serverId)
      || null;
    if (!workspace || workspace.provider !== 'tmux') return null;

    const effectiveIds = [...new Set(
      (Array.isArray(paneIds) && paneIds.length ? paneIds : (paneId ? [paneId] : []))
        .filter((id) => typeof id === 'string' && id),
    )];
    if (!effectiveIds.length) return null;

    const primaryPaneId = (paneId && effectiveIds.includes(paneId)) ? paneId : effectiveIds[0];
    const currentWindowId = this.target?.windowId || null;
    const currentSessionId = this.target?.sessionId || null;
    const serializedGroup = effectiveIds.length >= 2 && stageGroup ? serializeStageGroup(stageGroup) : null;
    const resolvedGroupId = serializedGroup ? (groupId || null) : null;
    const movingAllPanes = effectiveIds.length >= this.panes.size;

    const sessions = (Array.isArray(workspace.sessions) ? workspace.sessions : []).filter((s) => s && s.id);
    const orderedSessions = [
      ...sessions.filter((s) => s.id === currentSessionId),
      ...sessions.filter((s) => s.id !== currentSessionId),
    ];
    const multiSession = orderedSessions.length > 1;

    const windowItems = [];
    for (const sess of orderedSessions) {
      const sessName = sess.name || sess.id;
      const otherWins = (Array.isArray(sess.windows) ? sess.windows : []).filter((w) => w && w.id && w.id !== currentWindowId);
      if (!otherWins.length) continue;
      if (multiSession && windowItems.length > 0) {
        windowItems.push({ separator: true });
      }
      for (const win of otherWins) {
        const winLabel = win.name || ('窗口 ' + (win.index ?? win.id));
        const label = multiSession ? `${sessName} / ${winLabel}` : winLabel;
        windowItems.push({
          id: 'move-to-win-' + win.id,
          label,
          action: () => this.onAction('move-to-window', {
            serverId,
            sourceWindowId: currentWindowId,
            paneId: primaryPaneId,
            paneIds: effectiveIds,
            targetWindowId: win.id,
            groupId: resolvedGroupId,
            stageGroup: serializedGroup,
            targetLabel: label,
          }),
        });
      }
    }

    const sessionNewItems = [];
    for (const sess of orderedSessions) {
      if (sess.id === currentSessionId && movingAllPanes) continue;
      const sessName = sess.name || sess.id;
      sessionNewItems.push({
        id: 'move-to-session-' + sess.id,
        label: `新建窗口（${sessName}）`,
        action: () => this.onAction('move-to-window', {
          serverId,
          sourceWindowId: currentWindowId,
          paneId: primaryPaneId,
          paneIds: effectiveIds,
          targetSessionId: sess.id,
          groupId: resolvedGroupId,
          stageGroup: serializedGroup,
          targetLabel: sessName,
        }),
      });
    }

    const children = [
      ...windowItems,
      ...(windowItems.length && sessionNewItems.length ? [{ separator: true }] : []),
      ...sessionNewItems,
    ];
    if (!children.length) {
      return { id: 'move-to-window', label: '移动到窗口', disabled: true };
    }
    return { id: 'move-to-window', label: '移动到窗口', children };
  }

  _openPaneRailMenu(paneId, pos = {}) {
    const ContextMenu = this.global.ContextMenu;
    if (!ContextMenu) return false;
    const entry = this.panes.get(paneId);
    const moveMenuItem = this._buildMoveToWindowMenuItem({ paneId });
    ContextMenu.open({
      ...(Number.isFinite(pos.x) ? { x: pos.x } : {}),
      ...(Number.isFinite(pos.y) ? { y: pos.y } : {}),
      ...(pos.anchor ? { anchor: pos.anchor } : {}),
      label: '窗格操作',
      items: [
        { id: 'split-h', label: '左右分窗', action: () => this.onAction('split', { paneId, direction: 'horizontal' }) },
        { id: 'split-v', label: '上下分窗', action: () => this.onAction('split', { paneId, direction: 'vertical' }) },
        { id: 'split-rich-browser', label: '拆分富窗格: 网页', action: () => this.onAction('split-rich', { paneId, direction: 'horizontal', kind: 'browser' }) },
        { id: 'split-rich-doc', label: '拆分富窗格: 文档', action: () => this.onAction('split-rich', { paneId, direction: 'horizontal', kind: 'doc' }) },
        {
          id: 'open-git-preview',
          label: '打开 Git 预览',
          children: [
            { id: 'git-preview-sidebar', label: '侧边栏', action: () => this.onAction('open-git-preview', { paneId, mode: 'sidebar' }) },
            { id: 'git-preview-replace', label: '覆盖当前窗格', action: () => this.onAction('open-git-preview', { paneId, mode: 'replace' }) },
            { id: 'git-preview-down', label: '向下分窗展示', action: () => this.onAction('open-git-preview', { paneId, mode: 'split-down' }) },
            { id: 'git-preview-right', label: '向右分窗展示', action: () => this.onAction('open-git-preview', { paneId, mode: 'split-right' }) },
          ],
        },
        ...(entry?.isRich ? [{ id: 'to-terminal', label: '切换回终端', action: () => this.onAction('set-pane-kind', { paneId, kind: 'terminal' }) }] : []),
        ...(this._isStageSplit() && containsStagePane(this.stageGroup, paneId) ? [
          { id: 'unstage', label: '退出窗格组', action: () => this.unstagePane(paneId) },
          ...(this.activeStageGroupId ? [{ id: 'dissolve-stage-group', label: '解散窗格组', action: () => this.dissolveStageGroup(this.activeStageGroupId) }] : []),
        ] : []),
        { id: 'zoom', label: this._isPaneFocusedStage(paneId) ? '还原窗格' : '最大化窗格', action: () => this._togglePaneZoom(paneId) },
        { id: 'rename', label: '重命名窗格', action: () => this.startRenamePane(paneId) },
        { id: 'break', label: '拆分为独立窗口', disabled: this.panes.size <= 1, action: () => this.onAction('break-pane', { paneId }) },
        ...(moveMenuItem ? [moveMenuItem] : []),
        ...(!entry?.isRich ? [{ id: 'history', label: '更多历史', action: () => this.onAction('history', { paneId }) }, { id: 'clear', label: '清屏', action: () => this.onAction('clear-pane', { paneId }) }] : []),
        { separator: true },
        { id: 'respawn', label: '重置窗格', danger: true, action: () => this.onAction('respawn-pane', { paneId }) },
        { id: 'close', label: '关闭窗格', danger: true, action: () => (this.panes.size <= 1 ? this.onAction('close-window', { paneId }) : this.onAction('close-pane', { paneId })) },
      ],
      ...this._menuTerminalFocus(entry),
    });
    return true;
  }

  _menuTerminalFocus(entry) {
    if (entry?.nativePlaceholder) {
      return { returnFocus: { isConnected: entry.nativePlaceholder.isConnected, focus: () => this.focus(entry.paneId) } };
    }
    return { onClose: () => entry?.term?.focus() };
  }

  _bindStageMenus() {
    const doc = this.global.document;
    const gitPreviewItem = (paneId) => ({
      id: 'open-git-preview',
      label: '打开 Git 预览',
      children: [
        { id: 'git-preview-sidebar', label: '侧边栏', action: () => this.onAction('open-git-preview', { paneId, mode: 'sidebar' }) },
        { id: 'git-preview-replace', label: '覆盖当前窗格', action: () => this.onAction('open-git-preview', { paneId, mode: 'replace' }) },
        { id: 'git-preview-down', label: '向下分窗展示', action: () => this.onAction('open-git-preview', { paneId, mode: 'split-down' }) },
        { id: 'git-preview-right', label: '向右分窗展示', action: () => this.onAction('open-git-preview', { paneId, mode: 'split-right' }) },
      ],
    });
    const openMenuForTarget = (targetEl, clientX, clientY, nativeSelection) => {
      const ContextMenu = this.global.ContextMenu;
      if (!ContextMenu) return false;
      const addTrigger = targetEl.closest?.('[data-stage-action="add-pane"]');
      if (addTrigger) {
        const mode = addTrigger.dataset.stageAddMode
          || (['ribbon', 'workplane'].includes(this.stageMode) ? this.stageMode : 'standalone');
        const viewport = addTrigger.closest('.seam-workplane-viewport');
        const pos = viewport ? computeWorkplaneCenterPos(viewport, this.workplaneState) : null;
        ContextMenu.open({
          x: clientX,
          y: clientY,
          label: '新建窗格',
          returnFocus: addTrigger,
          items: [
            ['terminal', '新建终端'],
            ['browser', '新建网页窗格'],
            ['doc', '新建文档窗格'],
            ['diff', '新建 Git 变更窗格'],
          ].map(([kind, label]) => ({
            id: 'add-pane-' + kind, label, action: () => this._requestAddPane({ mode, kind, pos }),
          })),
        });
        return true;
      }
      const rail = targetEl.closest?.('[data-context-zone="pane-rail"]');
      if (rail) {
        return this._openPaneRailMenu(rail.dataset.paneId, { x: clientX, y: clientY });
      }

      const stagedCardItems = (paneId) => {
        const stagedItems = [];
        if (paneId !== this.activePaneId) {
          stagedItems.push({ id: 'focus', label: '聚焦窗格', action: () => this.selectPane(paneId) });
        }
        if (this._isStageSplit()) {
          stagedItems.push({ id: 'unstage', label: '收回至后台', action: () => this.unstagePane(paneId) });
        }
        const moveItem = this._buildMoveToWindowMenuItem({ paneId });
        if (moveItem) stagedItems.push(moveItem);
        if (stagedItems.length) stagedItems.push({ separator: true });
        stagedItems.push({ id: 'close', label: '关闭窗格', danger: true, action: () => this._requestCloseCollapsedPane(paneId) });
        return stagedItems;
      };

      const memberRow = targetEl.closest?.('.seam-group-member-row[data-pane-id]');
      if (memberRow && !memberRow.classList.contains('is-subagent') && !memberRow.dataset.workerId) {
        const paneId = memberRow.dataset.paneId;
        if (this.panes.has(paneId)) {
          const isStaged = this._isSpatialFocusMode() && containsStagePane(this.stageGroup, paneId);
          const moveItem = isStaged ? null : this._buildMoveToWindowMenuItem({ paneId });
          ContextMenu.open({
            x: clientX,
            y: clientY,
            label: '窗格操作',
            items: isStaged
              ? stagedCardItems(paneId)
              : [
                  { id: 'focus', label: '切换到主舞台', action: () => this.selectPane(paneId) },
                  { id: 'split-right', label: '向右拉入分屏', action: () => this.splitPaneIntoStage(paneId, 'right') },
                  { id: 'split-bottom', label: '向下拉入分屏', action: () => this.splitPaneIntoStage(paneId, 'bottom') },
                  ...(moveItem ? [moveItem] : []),
                  { separator: true },
                  { id: 'close', label: '关闭窗格', danger: true, action: () => this._requestCloseCollapsedPane(paneId) },
                ],
          });
          return true;
        }
      }

      const paneCard = targetEl.closest?.('.seam-wing-card[data-pane-id], .seam-deck-back[data-pane-id], .seam-wp-sheet[data-pane-id]');
      if (paneCard && !(paneCard.dataset.workerId && !paneCard.classList.contains('is-pane-group'))) {
        const paneId = paneCard.dataset.paneId;
        if (this.panes.has(paneId)) {
          const isWorkplane = paneCard.classList.contains('seam-wp-sheet');
          const isStaged = !isWorkplane && this._isSpatialFocusMode() && containsStagePane(this.stageGroup, paneId);
          const moveItem = isStaged ? null : this._buildMoveToWindowMenuItem({ paneId });
          ContextMenu.open({
            x: clientX,
            y: clientY,
            label: '窗格操作',
            items: isWorkplane
              ? [
                  { id: 'focus', label: '聚焦窗格', action: () => { this.selectPane(paneId); this.setStageMode('cockpit'); } },
                  ...(moveItem ? [moveItem] : []),
                  { separator: true },
                  { id: 'close', label: '关闭窗格', danger: true, action: () => this._requestCloseCollapsedPane(paneId) },
                ]
              : isStaged
                ? stagedCardItems(paneId)
                : [
                    { id: 'focus', label: '切换到主舞台', action: () => this.selectPane(paneId) },
                    { id: 'split-right', label: '向右拉入分屏', action: () => this.splitPaneIntoStage(paneId, 'right') },
                    { id: 'split-bottom', label: '向下拉入分屏', action: () => this.splitPaneIntoStage(paneId, 'bottom') },
                    ...(moveItem ? [moveItem] : []),
                    { separator: true },
                    { id: 'close', label: '关闭窗格', danger: true, action: () => this._requestCloseCollapsedPane(paneId) },
                  ],
          });
          return true;
        }
      }

      const groupCard = targetEl.closest?.('.seam-wing-card.is-pane-group[data-group-id], .seam-deck-back.is-pane-group[data-group-id]');
      if (groupCard) {
        const group = this.stageGroups.find((g) => g.id === groupCard.dataset.groupId);
        if (group) {
          const isActiveGroup = group.id === this.activeStageGroupId;
          const memberIds = [...collectStagePaneIds(group.root)].filter((id) => this.panes.has(id));
          const moveGroupItem = memberIds.length
            ? this._buildMoveToWindowMenuItem({
              paneId: memberIds[0],
              paneIds: memberIds,
              groupId: group.id,
              stageGroup: serializeStageGroup(group.root),
            })
            : null;
          ContextMenu.open({
            x: clientX,
            y: clientY,
            label: '窗格组操作',
            items: [
              ...(isActiveGroup ? [] : [{ id: 'select-group', label: '打开窗格组', action: () => this.selectStageGroup(group.id) }]),
              { id: 'dissolve-group', label: '解散窗格组', action: () => this.dissolveStageGroup(group.id) },
              ...(moveGroupItem ? [moveGroupItem] : []),
              ...(memberIds.length ? [
                { separator: true },
                {
                  id: 'close-group-member',
                  label: '关闭窗格',
                  danger: true,
                  children: memberIds.map((memberId) => {
                    const memberEntry = this.panes.get(memberId);
                    const memberTitle = String(memberEntry?.titleEl?.textContent || memberEntry?.meta?.title || memberEntry?.meta?.command || memberId).trim();
                    return {
                      id: 'close-' + memberId,
                      label: '#' + ((memberEntry?.meta?.index ?? 0) + 1) + ' ' + memberTitle,
                      danger: true,
                      action: () => this._requestCloseCollapsedPane(memberId),
                    };
                  }),
                },
              ] : []),
            ],
          });
          return true;
        }
      }

      const divider = targetEl.closest?.('[data-context-zone="divider"]');
      if (divider) {
        ContextMenu.open({
          x: clientX,
          y: clientY,
          label: '分窗布局',
          items: [
            { id: 'even-horizontal', label: '左右均分布局', action: () => this.onAction('equalize', { layout: 'even-horizontal' }) },
            { id: 'even-vertical', label: '上下均分布局', action: () => this.onAction('equalize', { layout: 'even-vertical' }) },
            { id: 'tiled', label: '平铺布局 (tiled)', action: () => this.onAction('equalize', { layout: 'tiled' }) },
          ],
        });
        return true;
      }

      const body = targetEl.closest?.('[data-context-zone="pane-body"]');
      if (body) {
        const paneId = body.dataset.paneId;
        const entry = this.panes.get(paneId);
        if (entry?.isRich) return false;
        const sel = typeof nativeSelection === 'string' ? nativeSelection : (entry?.term?.getSelection?.() || '');
        const cwd = entry?.meta?.cwd || '';
        ContextMenu.open({
          x: clientX,
          y: clientY,
          label: '终端操作',
          items: [
            { id: 'copy', label: '复制选中', disabled: !sel, action: () => { if (sel) this.copy(stripTerminalSelectionGutter(sel)); } },
            { id: 'paste', label: '粘贴', action: async () => {
              const text = await this.global.navigator.clipboard?.readText?.();
              if (text) this.paste(text, paneId);
            } },
            { id: 'search', label: '查找', action: () => this.openSearch(paneId) },
            { id: 'clear', label: '清屏', action: () => this.onAction('clear-pane', { paneId }) },
            { separator: true },
            { id: 'split-h', label: '左右分窗', action: () => this.onAction('split', { paneId, direction: 'horizontal' }) },
            { id: 'split-v', label: '上下分窗', action: () => this.onAction('split', { paneId, direction: 'vertical' }) },
            gitPreviewItem(paneId),
            { id: 'history', label: '更多历史', action: () => this.onAction('history', { paneId }) },
            ...(cwd ? [{ id: 'copy-cwd', label: '复制工作目录', action: () => this.copy(cwd) }] : []),
            { separator: true },
            { id: 'respawn', label: '重置窗格', danger: true, action: () => this.onAction('respawn-pane', { paneId }) },
            { id: 'close', label: '关闭窗格', danger: true, action: () => (this.panes.size <= 1 ? this.onAction('close-window', { paneId }) : this.onAction('close-pane', { paneId })) },
          ],
          ...this._menuTerminalFocus(entry),
        });
        return true;
      }
      return false;
    };

    this._openStageMenu = openMenuForTarget;
    this._listen(this.stage, 'contextmenu', (event) => {
      // Zone 2: Shift+Right-Click passes straight through to tmux / TUI mouse apps.
      if (event.shiftKey && event.target.closest?.('[data-context-zone="pane-body"]')) return;
      if (openMenuForTarget(event.target, event.clientX, event.clientY)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });

    if (this.global.ContextMenu?.installLongPress) {
      this.cleanups.push(this.global.ContextMenu.installLongPress(
        this.stage,
        '[data-context-zone="pane-rail"], [data-context-zone="divider"]',
        (el, coords) => openMenuForTarget(el, coords.clientX, coords.clientY),
      ));
    }

    // Ensure pressing Escape inside rename input stays localized cleanly.
    this._listen(this.global, 'notifications-changed', () => this.syncAttention());
    this._listen(this.global, 'agent-status-changed', () => this._syncAgentVisuals());
  }

  startRenamePane(paneId) {
    const entry = this.panes.get(paneId);
    if (!entry || entry.rail.querySelector('.pane-rename-input')) return;
    const doc = this.global.document;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'pane-rename-input';
    input.value = entry.meta.label || entry.titleEl.textContent || '';
    input.maxLength = 80;
    entry.titleEl.hidden = true;
    entry.titleEl.after(input);
    this._syncChromelessState();
    if (this.nativeTerminal) this._scheduleNativeGeometry();
    input.focus();
    input.select();

    let settled = false;
    const finish = (commit) => {
      if (settled) return;
      settled = true;
      input.remove();
      entry.titleEl.hidden = false;
      const label = input.value.trim();
      if (commit && label && label !== entry.meta.label) {
        entry.meta.label = label;
        this._updatePaneMeta(entry, entry.meta);
        this.onAction('rename-pane', { paneId, label });
      }
      this._syncChromelessState();
      if (this.nativeTerminal) this._scheduleNativeGeometry();
      this.focus(entry.paneId);
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  syncAttention() {
    if (this.parked || !this.visible) return;
    const items = this.global.NotificationPanel?.needsYou?.() || [];
    const byPane = new Map();
    for (const item of items) {
      if (item.paneId) byPane.set(item.paneId, item);
    }
    for (const entry of this.panes.values()) {
      const notice = byPane.get(entry.paneId);
      if (!notice) {
        entry.statusBadge.hidden = true;
        entry.el.classList.remove('is-needs-you');
        continue;
      }
      entry.statusBadge.hidden = false;
      entry.el.classList.add('is-needs-you');
      entry.statusBadge.className = 'pane-status ' + (notice.state === 'failed' ? 'is-failed' : 'is-waiting');
      entry.statusBadge.textContent = notice.state === 'failed' ? '◆ 异常停止' : '◆ 等待确认';
    }
    this._renderMobilePaneBar();
  }

  _publishContext() {
    const active = this.activePaneId && this.panes.get(this.activePaneId);
    const pane = validateTarget({
      serverId: this.target.serverId,
      instanceId: this.target.instanceId,
      sessionId: this.target.sessionId,
      windowId: this.target.windowId,
      paneId: active?.paneId || this.activePaneId,
    });
    if (!pane) return;
    const next = Object.freeze({
      ...pane,
      clientId: this.target.clientId,
      cwd: active?.meta?.cwd || '',
      command: active?.meta?.command || '',
      title: active?.meta?.title || '',
      label: active?.meta?.label || '',
      paneTitle: active?.titleEl?.textContent?.trim() || '',
    });
    if (!this.context || ['paneId', 'windowId', 'sessionId', 'cwd', 'command', 'label', 'paneTitle'].some((k) => this.context[k] !== next[k])) {
      this.context = next;
      this.onContext(next);
    }
  }

  requestContext() {
    if (this.status !== 'live' || !this.hydrated || !this.context) {
      return Promise.reject(new Error('工作台尚未确认当前窗格'));
    }
    return Promise.resolve(this.context);
  }

  _send(message) {
    if (!this.disposed && this.ws?.readyState === 1) {
      return this.ws.send(JSON.stringify(message)) !== false;
    }
    return false;
  }

  _beginInputBatch(entry) {
    if (!entry) return;
    entry.inputBatchActive = true;
    entry.inputBatchBuf = '';
  }

  _flushInputBatch(entry) {
    if (!entry) return;
    entry.inputBatchActive = false;
    const data = entry.inputBatchBuf;
    entry.inputBatchBuf = '';
    if (data && !this.disposed && this.status === 'live' && this._isPaneInputAllowed(entry.paneId) && entry.hydrated && !entry.restoring) {
      this.inputVersion++;
      this._sendInput(entry.paneId, data, false);
    }
  }

  _clearHoverTimer(entry) {
    if (!entry) return;
    if (entry.hoverTimer != null) {
      this.global.clearTimeout(entry.hoverTimer);
      entry.hoverTimer = null;
    }
    entry.pendingHoverSeq = null;
  }

  _sendInputImmediate(paneId, data, binary = false) {
    if (this.disposed || typeof data !== 'string' || !paneId) return false;
    const attachSeq = (frame) => {
      if (!this._inputAckSupported) return frame;
      const n = (this._paneInputSeqs?.get(paneId) || 0) + 1;
      this._paneInputSeqs?.set(paneId, n);
      frame.seq = n;
      return frame;
    };
    if (!binary) {
      for (const chunk of iterateUtf8InputChunks(data, DEFAULT_PASTE_CHUNK_MAX_BYTES)) {
        if (!this._send(attachSeq({ type: 'input', paneId, data: chunk }))) return false;
      }
      return true;
    }
    const bytes = Uint8Array.from(data, (ch) => ch.charCodeAt(0));
    for (let start = 0; start < bytes.length; start += INPUT_CHUNK_BYTES) {
      let raw = '';
      for (const byte of bytes.subarray(start, start + INPUT_CHUNK_BYTES)) raw += String.fromCharCode(byte);
      if (!this._send(attachSeq({ type: 'input', paneId, encoding: 'base64', data: this.global.btoa(raw) }))) return false;
    }
    return true;
  }

  _sendInput(paneId, data, binary = false) {
    if (this.disposed || typeof data !== 'string' || !paneId) return false;
    if (binary) return this._sendInputImmediate(paneId, data, true);
    const entry = this.panes.get(paneId);
    if (entry?.inputBatchActive) {
      entry.inputBatchBuf += data;
      return true;
    }
    if (entry && entry.pointerType === 'mousemove' && SGR_HOVER_MOVE_RE.test(data)) {
      entry.pendingHoverSeq = data;
      if (entry.hoverTimer == null) {
        entry.hoverTimer = this.global.setTimeout(() => {
          entry.hoverTimer = null;
          const pending = entry.pendingHoverSeq;
          entry.pendingHoverSeq = null;
          if (pending && !this.disposed && this.status === 'live' && this._isPaneInputAllowed(paneId) && entry.hydrated && !entry.restoring) {
            this._sendInputImmediate(paneId, pending, false);
          }
        }, 16);
      }
      return true;
    }
    if (entry) this._clearHoverTimer(entry);
    return this._sendInputImmediate(paneId, data, false);
  }

  getActivePaneModes(paneId = this.activePaneId) {
    const entry = paneId && this.panes.get(paneId);
    if (!entry) return { applicationCursorKeysMode: false, kittyKeyboardFlags: 0, modifyOtherKeys: 0, mouseTrackingMode: 'none', sgrMouseMode: false, sgrMousePixelsMode: false };
    const kitty = entry.kittyTracker?.snapshot ? entry.kittyTracker.snapshot() : {};
    const appCursor = typeof entry.term?.modes?.applicationCursorKeysMode === 'boolean'
      ? entry.term.modes.applicationCursorKeysMode
      : Boolean(entry.mobileModes?.applicationCursorKeysMode);
    return {
      applicationCursorKeysMode: appCursor,
      kittyKeyboardFlags: kitty.flags || 0,
      modifyOtherKeys: kitty.modifyOtherKeys || 0,
      mouseTrackingMode: entry.term?.modes?.mouseTrackingMode || entry.mobileModes?.mouseTrackingMode || 'none',
      sgrMouseMode: Boolean(entry.mobileModes?.sgrMouseMode),
      sgrMousePixelsMode: Boolean(entry.mobileModes?.sgrMousePixelsMode),
    };
  }

  _emitStickyState(prevCtrl, prevSerialized) {
    const nextCtrl = this.stickyModifiers.ctrl !== 'off';
    this.stickyCtrl = nextCtrl;
    if (prevCtrl !== nextCtrl) {
      this.onStickyModifierChange({ ctrl: nextCtrl });
    }
    const nextSerialized = `${this.stickyModifiers.ctrl}|${this.stickyModifiers.alt}|${this.stickyModifiers.shift}`;
    if (prevSerialized !== nextSerialized) {
      this.onStickyStateChange({
        ctrl: nextCtrl,
        alt: this.stickyModifiers.alt !== 'off',
        shift: this.stickyModifiers.shift !== 'off',
        modes: { ...this.stickyModifiers },
      });
    }
  }

  setStickyModifier(name, armedOrMode) {
    if (this.disposed || !(name in this.stickyModifiers)) return false;
    const prevCtrl = this.stickyCtrl;
    const prevSerialized = `${this.stickyModifiers.ctrl}|${this.stickyModifiers.alt}|${this.stickyModifiers.shift}`;
    const nextMode = (armedOrMode === 'off' || armedOrMode === 'once' || armedOrMode === 'locked')
      ? armedOrMode
      : (armedOrMode ? 'once' : 'off');
    this.stickyModifiers = { ...this.stickyModifiers, [name]: nextMode };
    this._emitStickyState(prevCtrl, prevSerialized);
    return nextMode !== 'off';
  }

  send(data, trackIntent = true, paneId = this.activePaneId) {
    const entry = paneId && this.panes.get(paneId);
    if (!this._canSendPaneInput(entry) || typeof data !== 'string') return false;
    if (hasActiveStickyModifier(this.stickyModifiers)) {
      const prevCtrl = this.stickyCtrl;
      const prevSerialized = `${this.stickyModifiers.ctrl}|${this.stickyModifiers.alt}|${this.stickyModifiers.shift}`;
      data = applyStickyModifiersToInput(data, this.stickyModifiers, this.getActivePaneModes(paneId));
      this.stickyModifiers = consumeOneShotModifiers(this.stickyModifiers);
      this._emitStickyState(prevCtrl, prevSerialized);
    }
    if (trackIntent) this.inputVersion++;
    const sent = this._sendInput(paneId, data, false);
    if (sent && trackIntent && data.length <= 32 && entry.webglAddon
      && this.global.__anymuxNativeTerminal === false && !this._lastMobileMode) {
      entry.echoUntil = this.global.performance.now() + 80;
    }
    return sent;
  }

  canSendInput(paneId = this.activePaneId) {
    const entry = paneId && this.panes.get(paneId);
    if (!this._canSendPaneInput(entry)) return false;
    if (this.ws && this.ws.readyState !== 1) return false;
    if (entry.nativePlaceholder) return !this.nativeBlocked;
    return !entry.term?.options?.disableStdin;
  }

  paste(text, paneId = this.activePaneId, options = {}) {
    const entry = paneId && this.panes.get(paneId);
    if (!this._canSendPaneInput(entry) || typeof text !== 'string') return false;
    if (this.ws && this.ws.readyState !== 1) return false;
    if (entry.nativePlaceholder) {
      this._syncNativeGeometry();
      if (this.nativeBlocked) return false;
      this.ws.native('paste', { paneId, text, forceBracketedPaste: options.forceBracketedPaste === true });
      this.inputVersion++;
      return true;
    }
    if (entry.term?.options?.disableStdin) return false;
    const usesTermData = (options.forceBracketedPaste && typeof entry.term?.input === 'function')
      || typeof entry.term?.paste === 'function';
    entry._programmaticPaste = (entry._programmaticPaste || 0) + 1;
    entry._programmaticPasteSent = false;
    try {
      const ok = pasteTerminalText(entry.term, text, {
        ...options,
        sendFallback: (payload) => {
          this.inputVersion++;
          return this._sendInput(paneId, entry.lineEditor?.input(payload) ?? payload, false);
        },
      });
      if (!ok) return false;
      if (usesTermData && entry._hasInputHandler && text.length > 0 && !entry._programmaticPasteSent) {
        return false;
      }
      return true;
    } finally {
      entry._programmaticPaste = Math.max(0, (entry._programmaticPaste || 1) - 1);
    }
  }

  selectPane(paneId, { focusNative = true } = {}) {
    if (this.disposed || !this.panes.has(paneId)) return false;
    this._pendingStageNewSelect = null;
    const prev = this.activePaneId;
    const isSpatial = this._isSpatialFocusMode();
    const prevStageIds = isSpatial ? this._stagePaneIds() : [];
    const alreadyStaged = isSpatial && containsStagePane(this.stageGroup, paneId);
    const shouldSwapStage = isSpatial && !this._isMobileSinglePane() && this.panes.size > 1 && !alreadyStaged;
    if (shouldSwapStage) {
      for (const leftId of prevStageIds) {
        if (leftId !== paneId && this.panes.has(leftId)) this._recordPaneFocusTime(leftId);
      }
    }
    if (prev && prev !== paneId) {
      this._recordPaneFocusTime(prev);
      this._capturePaneScrollAnchor(this.panes.get(prev), { lock: true });
      const targetEntry = this.panes.get(paneId);
      if (targetEntry?.scrollAnchor?.locked) {
        targetEntry.scrollAnchor = { ...targetEntry.scrollAnchor, lockUntil: Date.now() + 1500 };
      }
    }
    this._recordPaneFocusTime(paneId);
    let stageGroupsChanged = false;
    if (shouldSwapStage) {
      this._syncActiveStageGroupEntry({ activePaneId: prev });
      const targetGroup = findStageGroupByPane(this.stageGroups, paneId);
      if (targetGroup) {
        this.activeStageGroupId = targetGroup.id;
        this.stageGroup = targetGroup.root;
        targetGroup.activePaneId = paneId;
      } else {
        this.activeStageGroupId = null;
        this.stageGroup = createStageGroup(paneId);
      }
      stageGroupsChanged = true;
    } else if (isSpatial && alreadyStaged && this.activeStageGroupId) {
      this._syncActiveStageGroupEntry({ activePaneId: paneId });
      stageGroupsChanged = prev !== paneId;
    }
    this.activePaneId = paneId;
    if (this._isMobile()) {
      this._localActivePaneId = paneId;
      this._mobilePaneDrawerOpen = false;
    } else if (!this.soloClient) {
      this._localActivePaneId = paneId;
    }
    this._syncActivePaneState();
    const keepSpatialZoom = isSpatial && this._canDriveTmuxZoom();
    const keepMobileZoom = this._canMobileDriveZoom();
    const targetIsParked = this._parkedStageSupported && this.panes.get(paneId)?.meta?.parked === true;
    let zoomSentBySync = false;
    let stageSwitchSent = false;
    if (this._isMobileSinglePane()) {
      const willMobileZoomNow = prev !== paneId && this.status === 'live' && keepMobileZoom;
      if (willMobileZoomNow) {
        this.zoomed = true;
        this._pendingZoomTarget = { value: true, paneId, preserveFocus: true, until: Date.now() + 2000 };
        this._reportPaneFocus({ deferSnapshot: true });
        this.zoomPane(paneId, true);
        zoomSentBySync = true;
      }
      this._renderTree();
      this._resetResizeGuard();
      if (!keepMobileZoom || prev === paneId) this.fit();
    } else if (this._isMobile()) {
      this._syncMobileViewportTransform(this.panes.get(paneId));
    } else if ((this.stageMode === 'cockpit' || this.stageMode === 'deck') && alreadyStaged) {
      if (prev !== paneId) this._refreshSpatialCards();
      if (stageGroupsChanged) this._notifyStageView({ persist: true });
    } else if (this.stageMode === 'cockpit' || this.stageMode === 'deck' || this.stageMode === 'ribbon') {
      const isCockpitOrDeckSwap = shouldSwapStage && (this.stageMode === 'cockpit' || this.stageMode === 'deck');
      const willStageSwitchNow = isCockpitOrDeckSwap && prev !== paneId && this._canDriveParkedStage();
      const willZoomNow = !willStageSwitchNow && isCockpitOrDeckSwap && prev !== paneId && this.status === 'live' && keepSpatialZoom;
      if (willStageSwitchNow) {
        // Under Option C2, dispatch stage-switch / membership sync before FLIP animation
        // so swap-pane -d completes in parallel with the transition with zero SIGWINCH.
        this._lastEvacuateSig = null;
        this._lastStageSplitSizeSig = null;
        this._reportPaneFocus({ deferSnapshot: false });
        if (this._stagePaneIds().length === 1) {
          if (!(this.serverStagePaneIds.length === 1 && this.serverStagePaneIds[0] === paneId)) {
            stageSwitchSent = this.stageSwitch(paneId);
          }
        } else {
          stageSwitchSent = this._syncParkedStageMembership();
        }
      } else if (willZoomNow) {
        // Dispatch pane-focus + zoom-pane before _renderTree starts the FLIP animation so tmux SIGWINCH overlaps the animation.
        this._reportPaneFocus({ deferSnapshot: true });
        zoomSentBySync = this._syncStageZoom();
        if (!zoomSentBySync) {
          this.zoomed = true;
          this._pendingZoomTarget = { value: true, paneId, preserveFocus: true, until: Date.now() + 2000 };
          this.zoomPane(paneId, true);
          zoomSentBySync = true;
        }
      }
      this._renderTree({ animate: true, immediateOrder: shouldSwapStage, focusStage: !this._isMobile() });
      if (isCockpitOrDeckSwap) {
        if (!keepSpatialZoom && !willStageSwitchNow && prev !== paneId && this.status === 'live') {
          this._pendingStageNewSelect = { paneId, until: Date.now() + 1500 };
        }
        const willSyncStageNow = !this._parkedStageSupported && this.status === 'live' && this._isStageSplit() && this._stageLayoutSupported && this.soloClient && this.sizeLease === 'owner' && !this._isMobile();
        if (!willZoomNow && !willStageSwitchNow) {
          this._reportPaneFocus({ deferSnapshot: Boolean(willSyncStageNow) });
          zoomSentBySync = this._syncStageZoom();
        }
        if (willSyncStageNow) this._scheduleStageLayoutSync({ immediate: true });
      }
      if (this._spatialFlipUntil <= Date.now()) {
        this.fit();
      }
      this._notifyStageView({ persist: shouldSwapStage });
    }
    // Dispatch tmux switch/zoom immediately before rebuilding sidebar/mobile rails and focusing xterm.
    if (prev !== paneId) {
      const canSendSelectPane = Boolean(!this._passive && (this.soloClient || this._isMobile() || this.sizeLease === 'owner' || this._paneLevelLeaseSupported || this._multiClientLayoutSupported));
      if (this.status === 'live') {
        this._pendingSelectPane = null;
        if (stageSwitchSent) {
          this._reportPaneFocus();
        } else if (keepSpatialZoom || keepMobileZoom) {
          this.zoomed = true;
          this._pendingZoomTarget = { value: true, paneId, preserveFocus: true, until: Date.now() + 2000 };
          this._reportPaneFocus({ deferSnapshot: !zoomSentBySync });
          if (!zoomSentBySync) this.zoomPane(paneId, true);
        } else {
          if (canSendSelectPane && !(this._isMobile() && targetIsParked)) {
            this._send({ type: 'select-pane', paneId });
          }
          const pendingMobileDemand = (this._isMobile() && !this.parked && this.visible && !this._passive)
            ? this._computeViewportDemand()
            : null;
          const willDeferMobileDemand = Boolean(
            pendingMobileDemand && this._viewportDemandSignature(pendingMobileDemand) !== this._lastViewportDemandSig,
          );
          this._reportPaneFocus({ deferSnapshot: willDeferMobileDemand });
        }
      } else {
        this._pendingSelectPane = paneId;
        if (keepSpatialZoom || keepMobileZoom) {
          this.zoomed = true;
          this._pendingZoomTarget = { value: true, paneId, preserveFocus: true, until: Date.now() + 2000 };
        }
        this._reportPaneFocus();
      }
      this._scheduleViewportDemand({ immediate: this._isMobile() });
      if (!this.parked && this.visible) {
        const nextEntry = this.panes.get(paneId);
        if (nextEntry && !nextEntry.webglAddon && nextEntry.body?.isConnected) {
          this._scheduleWebglAddons();
        }
      }
    } else {
      this._reportPaneFocus();
    }
    this._renderLeaseBar();
    this._renderPaneTakeovers();
    this._renderMobilePaneBar();
    this._syncInputGates();
    this._publishContext();
    if (!this._isMobile()) {
      const targetEntry = this.panes.get(paneId);
      if (targetEntry?.term && this.global.document?.activeElement !== targetEntry.term.textarea) {
        targetEntry.term.focus();
      }
      if (targetEntry?.nativePlaceholder && focusNative) {
        if (this._spatialFlipUntil > Date.now()) {
          if (!this.nativeBlocked) {
            this.nativeFocusRequest = null;
            this.ws?.native?.('focus', { paneId });
          } else {
            this.nativeFocusRequest = paneId;
          }
        } else {
          this.nativeFocusRequest = paneId;
          this._syncNativeGeometry();
        }
      }
      if (prev && prev !== paneId && this.panes.size > 1 && targetEntry?.el && this.stageMode !== 'cockpit' && this.stageMode !== 'deck' && !this.zoomed) {
        this.global.clearTimeout(targetEntry._locateTimer);
        const timer = this.global.setTimeout(() => {
          targetEntry._locateTimer = null;
          targetEntry.el?.classList?.remove('is-locate-flash');
        }, 1200);
        targetEntry._locateTimer = timer;
        this._restartLocateFlash(targetEntry.el, () => targetEntry._locateTimer === timer);
      }
    }
    return true;
  }

  zoomPane(paneId = this.activePaneId, zoomed) {
    if (!paneId || !this.panes.has(paneId)) return false;
    return this._send({ type: 'zoom-pane', paneId, ...(typeof zoomed === 'boolean' ? { zoomed } : {}) });
  }

  takeover(options = null) {
    this._leasePending = true;
    this._renderLeaseBar();
    this._renderPaneTakeovers();
    const payload = { type: 'takeover' };
    if (options && typeof options === 'object') {
      if (options.paneId) payload.paneId = options.paneId;
      if (options.claimSize === true) payload.claimSize = true;
    }
    const sent = this._send(payload);
    if (!sent) {
      this._leasePending = false;
      this._renderLeaseBar();
      this._renderPaneTakeovers();
    }
    return sent;
  }

  releaseTakeover() {
    return this._send({ type: 'release-takeover' });
  }

  getPaneMeta(paneId) {
    return this.panes.get(paneId)?.meta || null;
  }

  /** Returns unzoomed layout cell dimensions when available, falling back to pane metadata. */
  getPaneLayoutSize(paneId) {
    const cell = findLayoutPaneNode(this.layoutTree, paneId);
    if (cell && Number(cell.width) > 0 && Number(cell.height) > 0) {
      return { width: Number(cell.width), height: Number(cell.height) };
    }
    const meta = this.getPaneMeta(paneId);
    return meta ? { width: meta.width, height: meta.height } : null;
  }

  getPaneRailSlots() {
    if (this.disposed) return { serverId: this.target.serverId, windowId: this.target.windowId, panes: [] };
    const panes = [];
    for (const entry of this.panes.values()) {
      if (entry.isRich || !entry.gitSlot) continue;
      panes.push({
        paneId: entry.paneId,
        cwd: entry.meta?.cwd || '',
        slotEl: entry.gitSlot,
        railEl: entry.rail,
        paneEl: entry.el,
      });
    }
    return { serverId: this.target.serverId, windowId: this.target.windowId, panes };
  }

  _emitPanesChanged() {
    if (typeof this.global?.dispatchEvent !== 'function' || typeof this.global?.CustomEvent !== 'function') return;
    this.global.dispatchEvent(new this.global.CustomEvent('workbench-panes-changed', {
      detail: { serverId: this.target.serverId, windowId: this.target.windowId, disposed: this.disposed },
    }));
  }

  requestResync(paneId = null, forceSnapshot = false) {
    return this._send({
      type: 'resync',
      ...(paneId ? { paneId } : {}),
      ...(forceSnapshot ? { forceSnapshot: true } : {}),
    });
  }

  _cancelResizeTimer() {
    if (this.resizeTimer != null) {
      this.global.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
  }

  _resetResizeGuard() {
    this.lastRequestedSize = null;
    this.lastRequestedStageSize = null;
    this._resizeHistory?.clear();
    this._resizeHistoryEnv = null;
  }

  _viewportEnvelopeKey(cell = this._cellMetrics()) {
    const mode = this._isMobileSinglePane()
      ? ('m:' + this.activePaneId)
      : (this._isMobile() ? 'ms' : 'd');
    const chromeless = !this._isMobile() && this.panes.size === 1
      && this._isPaneChromeless(this.panes.values().next().value) ? 1 : 0;
    let stageBox = '';
    if (!this._isMobileSinglePane() && this.zoomed && this.panes.size > 1) {
      const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
      if (active?.el?.clientWidth > 0 && active?.el?.clientHeight > 0) {
        stageBox = active.el.clientWidth + 'x' + active.el.clientHeight;
      }
    }
    return [
      this.treeHost.clientWidth,
      this.treeHost.clientHeight,
      Math.round(cell.width * 10),
      Math.round(cell.height * 10),
      this.fontSize,
      this.zoomed ? 1 : 0,
      mode,
      chromeless,
      this.stageMode,
      this.stageMode === 'cockpit' ? this.cockpitLayout : '',
      stageBox,
    ].join('|');
  }

  _fitEnvelopeKey(cell = this._cellMetrics()) {
    return this._viewportEnvelopeKey(cell) + '|' + (this._layoutTopologyKey() || '');
  }

  _hasMeasuredCellMetrics() {
    if (this.nativeTerminal) return Boolean(this.nativeCellMetrics);
    let hasTerminal = false;
    for (const entry of this.panes.values()) {
      if (!entry?.term || entry.isRich) continue;
      if (entry.el?.closest?.('.seam-stage-ghost')) continue;
      hasTerminal = true;
      const dims = entry.term?._core?._renderService?.dimensions?.css?.cell;
      if (dims?.width > 2 && dims?.height > 4) return true;
      if (entry.body?.isConnected) {
        const screen = entry.body.querySelector?.('.xterm-screen');
        if (screen && screen.offsetWidth > 0 && screen.offsetHeight > 0 && entry.term.cols > 0 && entry.term.rows > 0) {
          return true;
        }
        if (screen && !entry.el?.closest?.('.is-stage-entering')) {
          const rect = screen.getBoundingClientRect?.();
          if (rect?.width > 0 && rect?.height > 0 && entry.term.cols > 0 && entry.term.rows > 0) {
            return true;
          }
        }
      }
    }
    return !hasTerminal;
  }

  _cellMetrics() {
    if (this.nativeTerminal && this.nativeCellMetrics) return this.nativeCellMetrics;
    const active = this.activePaneId && this.panes.get(this.activePaneId);
    const ordered = active ? [active, ...this.panes.values()] : [...this.panes.values()];
    const dpr = this.global.devicePixelRatio || 1;
    // Pass 1: prefer renderer metrics unaffected by CSS FLIP transforms.
    for (const entry of ordered) {
      if (!entry?.term || entry.el?.closest?.('.seam-stage-ghost')) continue;
      const stable = readStableCellSize(entry.term, dpr);
      if (stable) return stable;
      const dims = entry.term?._core?._renderService?.dimensions?.css?.cell;
      if (dims?.width > 2 && dims?.height > 4) return { width: dims.width, height: dims.height };
    }
    // Pass 2: DOM fallback using layout offsetWidth/offsetHeight first, never transformed getBoundingClientRect.
    for (const entry of ordered) {
      if (!entry?.term || !entry.body?.isConnected || entry.el?.closest?.('.seam-stage-ghost')) continue;
      const screen = entry.body.querySelector?.('.xterm-screen');
      if (!screen || entry.term.cols <= 0 || entry.term.rows <= 0) continue;
      if (screen.offsetWidth > 0 && screen.offsetHeight > 0) {
        return { width: screen.offsetWidth / entry.term.cols, height: screen.offsetHeight / entry.term.rows };
      }
      if (!entry.el?.closest?.('.is-stage-entering')) {
        const rect = screen.getBoundingClientRect?.();
        if (rect?.width > 0 && rect?.height > 0) {
          return { width: rect.width / entry.term.cols, height: rect.height / entry.term.rows };
        }
      }
    }
    return { width: 8.4, height: Math.max(14, Math.round(this.fontSize * 1.35)) };
  }

  _tileChromeMetrics() {
    const win = this.global;
    let hostPadX = 0;
    let hostPadY = 0;
    let paneBorderX = 0;
    let paneBorderY = 0;
    let dividerPx = DIVIDER_PX;
    if (typeof win?.getComputedStyle === 'function' && this.treeHost?.isConnected) {
      const hcs = win.getComputedStyle(this.treeHost);
      hostPadX = (parseFloat(hcs?.paddingLeft) || 0) + (parseFloat(hcs?.paddingRight) || 0);
      hostPadY = (parseFloat(hcs?.paddingTop) || 0) + (parseFloat(hcs?.paddingBottom) || 0);
      const samplePane = this.treeHost.querySelector('.seam-pane');
      if (samplePane && (samplePane.offsetWidth > 0 || samplePane.clientWidth > 0)) {
        const pcs = win.getComputedStyle(samplePane);
        paneBorderX = (parseFloat(pcs?.borderLeftWidth) || 0) + (parseFloat(pcs?.borderRightWidth) || 0);
        paneBorderY = (parseFloat(pcs?.borderTopWidth) || 0) + (parseFloat(pcs?.borderBottomWidth) || 0);
      }
      const sampleV = this.treeHost.querySelector('.seam-divider.is-v');
      const sampleH = this.treeHost.querySelector('.seam-divider.is-h');
      const measuredDiv = (sampleV?.offsetWidth > 0 ? sampleV.offsetWidth : 0)
        || (sampleH?.offsetHeight > 0 ? sampleH.offsetHeight : 0);
      if (measuredDiv > 0) dividerPx = measuredDiv;
    }
    return { hostPadX, hostPadY, paneBorderX, paneBorderY, dividerPx };
  }

  _measureMobileTargetGrid(entry = null) {
    const w = this.treeHost?.clientWidth || 0;
    const h = this.treeHost?.clientHeight || 0;
    if (!w || !h) return null;
    const cell = this._cellMetrics();
    const activeEntry = entry || (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    const isRich = Boolean(activeEntry?.isRich);
    const chromeW = isRich ? 0 : PANE_PAD_X;
    const chromeH = this._effectiveRailPx() + (isRich ? 0 : PANE_PAD_Y);
    const usableW = Math.max(cell.width * 2, w - chromeW);
    const usableH = Math.max(cell.height * 2, h - chromeH);
    return {
      cols: Math.max(2, Math.floor(usableW / cell.width)),
      rows: Math.max(2, Math.floor(usableH / cell.height)),
    };
  }

  _cancelViewportDemandTimer() {
    if (this._viewportDemandTimer != null) {
      this.global.clearTimeout(this._viewportDemandTimer);
      this._viewportDemandTimer = null;
    }
  }

  _computeViewportDemand() {
    if (!this._multiClientLayoutSupported || this.panes.size <= 1 || !this._hasMeasuredCellMetrics()) return null;
    if (this._isMobile()) {
      const paneId = this.activePaneId && this.panes.has(this.activePaneId) ? this.activePaneId : null;
      if (!paneId) return null;
      const grid = this._measureMobileTargetGrid(this.panes.get(paneId));
      if (!grid || grid.cols < 2 || grid.rows < 2) return null;
      return { mode: 'mobile', panes: [{ paneId, cols: grid.cols, rows: grid.rows }] };
    }
    if (this._isSpatialFocusMode()) {
      if (this._isStageSplit()) {
        const targets = this._measureStagePaneTargets();
        if (targets?.length) return { mode: 'spatial', panes: targets };
      }
      const paneId = this.activePaneId && this.panes.has(this.activePaneId) ? this.activePaneId : null;
      if (!paneId) return null;
      const activeEntry = this.panes.get(paneId);
      const cell = this._cellMetrics();
      const railPx = this._effectiveRailPx();
      let w = activeEntry?.el?.clientWidth || 0;
      let h = activeEntry?.el?.clientHeight || 0;
      if (!(w > 0 && h > 0)) {
        const stageEl = this.treeHost.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
        if (stageEl?.clientWidth > 0 && stageEl?.clientHeight > 0) {
          w = stageEl.clientWidth;
          h = stageEl.clientHeight;
        } else {
          w = this.treeHost.clientWidth || 0;
          h = this.treeHost.clientHeight || 0;
        }
      }
      if (!(w > 0 && h > 0)) return null;
      const isRich = Boolean(activeEntry?.isRich);
      const padX = isRich ? 0 : PANE_PAD_X;
      const padY = isRich ? 0 : PANE_PAD_Y;
      const cols = Math.max(2, Math.floor(Math.max(cell.width * 2, w - padX) / cell.width));
      const rows = Math.max(2, Math.floor(Math.max(cell.height * 2, h - (railPx + padY)) / cell.height));
      return { mode: 'spatial', panes: [{ paneId, cols, rows }] };
    }
    return { mode: 'tile', panes: null };
  }

  _viewportDemandSignature(demand) {
    if (!demand) return '';
    return `${demand.mode}|${demand.panes ? demand.panes.map((p) => `${p.paneId}:${p.cols}x${p.rows}`).join(',') : '*'}`;
  }

  _scheduleViewportDemand({ immediate = false } = {}) {
    if (this.disposed || this.parked || !this.visible || this._passive || !this._multiClientLayoutSupported || this.status !== 'live' || this.ws?.readyState !== 1) {
      this._cancelViewportDemandTimer();
      return false;
    }
    const dispatch = () => {
      this._viewportDemandTimer = null;
      if (this.disposed || this.parked || !this.visible || this._passive || !this._multiClientLayoutSupported || this.status !== 'live' || this.ws?.readyState !== 1) {
        return false;
      }
      const demand = this._computeViewportDemand();
      if (!demand) return false;
      const sig = this._viewportDemandSignature(demand);
      if (sig === this._lastViewportDemandSig) return false;
      if (this._send({ type: 'viewport-demand', mode: demand.mode, panes: demand.panes })) {
        this._lastViewportDemandSig = sig;
        return true;
      }
      return false;
    };
    this._cancelViewportDemandTimer();
    if (immediate) return dispatch();
    this._viewportDemandTimer = this.global.setTimeout(dispatch, 40);
    return true;
  }

  _measureWindowGrid() {
    const { cols, rows } = this._measureWindowGridDetailed();
    return { cols, rows };
  }

  _measureWindowGridDetailed(measuredCell = null) {
    let w = this.treeHost.clientWidth;
    let h = this.treeHost.clientHeight;
    if (!w || !h) return { cols: 0, rows: 0, tileChrome: null, layoutMetrics: null };
    const cell = measuredCell || this._cellMetrics();
    const railPx = this._effectiveRailPx();
    if (this._isMobileUnzoomedRatioMode()) {
      const activeEntry = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
      const isRich = Boolean(activeEntry?.isRich);
      const chromeW = isRich ? 0 : PANE_PAD_X;
      const chromeH = railPx + (isRich ? 0 : PANE_PAD_Y);
      const usableW = Math.max(cell.width * 2, w - chromeW);
      const usableH = Math.max(cell.height * 2, h - chromeH);
      const targetCols = Math.max(2, Math.floor(usableW / cell.width));
      const targetRows = Math.max(2, Math.floor(usableH / cell.height));
      const paneW = activeEntry?.meta?.width;
      const paneH = activeEntry?.meta?.height;
      const envKey = this._fitEnvelopeKey(cell);
      const alreadyAttempted = this._resizeHistoryEnv === envKey && this._resizeHistory.size > 0;
      const solveAxis = (axis, target, winSize, paneSize, maxDim) => {
        if (Number.isInteger(paneSize) && Number.isInteger(winSize)) {
          if (paneSize === target) return winSize;
          if (alreadyAttempted && paneSize >= target - 1 && paneSize <= target) return winSize;
        }
        const info = this.layoutTree ? measureActivePaneAxis(this.layoutTree, activeEntry?.paneId, this.panes, axis) : null;
        if (info?.found && info.paneContent > 0 && info.totalContent > 0) {
          const share = Math.max(0.25, Math.min(1, info.paneContent / info.totalContent));
          return Math.max(2, Math.min(maxDim, Math.round(target / share) + info.fixed));
        }
        const ratio = (Number.isInteger(paneSize) && Number.isInteger(winSize) && winSize > 0)
          ? Math.max(0.25, Math.min(1, paneSize / winSize))
          : 1;
        return Math.max(2, Math.min(maxDim, Math.round(target / ratio)));
      };
      return {
        cols: solveAxis('row', targetCols, this.windowCols, paneW, 240),
        rows: solveAxis('col', targetRows, this.windowRows, paneH, 160),
        tileChrome: null,
        layoutMetrics: null,
      };
    }
    let netWidthPx;
    let netHeightPx;
    let tileChrome = null;
    let layoutMetrics = null;
    const isParkedSoloStage = this._parkedStageSupported && !this._isMobile() && this._isSpatialFocusMode() && !this._isStageSplit();
    const isParkedStageSplit = this._parkedStageSupported && !this._isMobile() && this._isSpatialFocusMode() && this._isStageSplit();
    const isParkedRibbonSolo = this._parkedStageSupported && !this._isMobile() && this.stageMode === 'ribbon' && this.serverStagePaneIds.length <= 1;
    if (this.zoomed || isParkedSoloStage || isParkedRibbonSolo) {
      const targetStagePaneId = isParkedRibbonSolo
        ? (this.serverStagePaneIds[0] || this.activePaneId)
        : this.activePaneId;
      const activeEntry = (targetStagePaneId && this.panes.get(targetStagePaneId)) || this.panes.values().next().value;
      if (!this._isMobile() && (this.stageMode === 'cockpit' || this.stageMode === 'deck' || this.stageMode === 'ribbon' || this.zoomed)) {
        const paneEl = activeEntry?.el;
        if (paneEl?.clientWidth > 0 && paneEl?.clientHeight > 0) {
          w = paneEl.clientWidth;
          h = paneEl.clientHeight;
        } else {
          const stageEl = this.treeHost.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
          if (stageEl?.clientWidth > 0 && stageEl?.clientHeight > 0) {
            const win = this.global;
            const pcs = paneEl && typeof win?.getComputedStyle === 'function' ? win.getComputedStyle(paneEl) : null;
            const bx = pcs ? ((parseFloat(pcs.borderLeftWidth) || 0) + (parseFloat(pcs.borderRightWidth) || 0)) : 0;
            const by = pcs ? ((parseFloat(pcs.borderTopWidth) || 0) + (parseFloat(pcs.borderBottomWidth) || 0)) : 0;
            w = Math.max(cell.width * 2, stageEl.clientWidth - bx);
            h = Math.max(cell.height * 2, stageEl.clientHeight - by);
          }
        }
      }
      const isRich = Boolean(activeEntry?.isRich);
      let padX = isRich ? 0 : PANE_PAD_X;
      let padY = isRich ? 0 : PANE_PAD_Y;
      if (!isRich && activeEntry?.body?.isConnected && typeof this.global?.getComputedStyle === 'function') {
        const bcs = this.global.getComputedStyle(activeEntry.body);
        const measuredX = (parseFloat(bcs?.paddingLeft) || 0) + (parseFloat(bcs?.paddingRight) || 0);
        const measuredY = (parseFloat(bcs?.paddingTop) || 0) + (parseFloat(bcs?.paddingBottom) || 0);
        if (measuredX > 0) padX = Math.max(padX, Math.ceil(measuredX));
        if (measuredY > 0) padY = Math.max(padY, Math.ceil(measuredY));
      }
      const chromeW = padX;
      const chromeH = railPx + padY;
      const paneW = activeEntry?.meta?.width;
      const paneH = activeEntry?.meta?.height;
      const paneMatchesZoomedWindow = Number.isInteger(paneH)
        && Number.isInteger(this.windowRows)
        && this.windowRows >= paneH
        && (this.windowRows - paneH) <= 2
        && (!Number.isInteger(paneW) || !Number.isInteger(this.windowCols) || paneW === this.windowCols);
      const borderRows = paneMatchesZoomedWindow
        ? (this.windowRows - paneH)
        : (Number.isInteger(this._zoomBorderRows) ? this._zoomBorderRows : 0);
      netWidthPx = chromeW;
      netHeightPx = chromeH - borderRows * cell.height;
    } else {
      tileChrome = this._tileChromeMetrics();
      if (isParkedStageSplit) {
        const stageEl = this.treeHost.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
        if (stageEl?.clientWidth > 0 && stageEl?.clientHeight > 0) {
          w = stageEl.clientWidth;
          h = stageEl.clientHeight;
        }
      } else {
        w = Math.max(cell.width * 2, w - tileChrome.hostPadX);
        h = Math.max(cell.height * 2, h - tileChrome.hostPadY);
      }
      layoutMetrics = measureLayoutMetrics(this.layoutTree, this.panes, cell, railPx, tileChrome);
      ({ netWidthPx, netHeightPx } = layoutMetrics);
    }
    const usableW = Math.max(cell.width * 2, w - netWidthPx);
    const usableH = Math.max(cell.height * 2, h - netHeightPx);
    return {
      cols: Math.max(2, Math.floor(usableW / cell.width)),
      rows: Math.max(2, Math.floor(usableH / cell.height)),
      tileChrome,
      layoutMetrics,
    };
  }

  applyMobileKeyboardLift(keyboardLiftPx = 0) {
    this._mobileKeyboardLift = Math.max(0, Number(keyboardLiftPx) || 0);
    const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    if (active) this._syncMobileViewportTransform(active);
  }

  _setMobileSwipePreview(entry, totalDx) {
    if (!entry?.el?.style) return;
    const visualDx = Math.max(-72, Math.min(72, totalDx * 0.38));
    entry.el.style.transform = `translate3d(${visualDx.toFixed(1)}px, 0, 0)`;
    entry.el.style.opacity = String(Math.max(0.86, 1 - Math.abs(visualDx) / 500));
  }

  _clearMobileSwipePreview(entry, { springBack = false } = {}) {
    const prevTransform = entry?.el?.style?.transform || '';
    const prevOpacity = entry?.el?.style?.opacity || '';
    if (entry?.el?.style) {
      entry.el.style.transform = '';
      entry.el.style.opacity = '';
    }
    const reducedMotion = Boolean(this.global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    if (springBack && prevTransform && !reducedMotion && typeof entry?.el?.animate === 'function') {
      try {
        entry.el.animate(
          [
            { transform: prevTransform, opacity: prevOpacity ? Number(prevOpacity) : 1 },
            { transform: 'translate3d(0px, 0, 0)', opacity: 1 },
          ],
          { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
      } catch { /* animation optional in jsdom */ }
    }
  }

  _hasHorizontalScrollAncestor(target, boundary, dx) {
    let node = target;
    while (node && node !== boundary) {
      const overflowX = (node.scrollWidth || 0) - (node.clientWidth || 0);
      if (overflowX > 2) {
        const left = node.scrollLeft || 0;
        if ((dx > 0 && left > 1) || (dx < 0 && left < overflowX - 1)) return true;
      }
      node = node.parentElement;
    }
    if (boundary) {
      const overflowX = (boundary.scrollWidth || 0) - (boundary.clientWidth || 0);
      if (overflowX > 2) {
        const left = boundary.scrollLeft || 0;
        if ((dx > 0 && left > 1) || (dx < 0 && left < overflowX - 1)) return true;
      }
    }
    return false;
  }

  _installRichMobilePaneSwipe(entry) {
    const { body } = entry;
    if (!body) return;
    let start = null;
    let lastPoint = null;
    let swiping = false;
    let lockedOut = false;

    const reset = ({ springBack = false } = {}) => {
      start = null;
      lastPoint = null;
      swiping = false;
      lockedOut = false;
      this._clearMobileSwipePreview(entry, { springBack });
    };

    const onStart = (event) => {
      if (!this._isMobile() || !entry.isRich || this.panes.size <= 1) return;
      if (event.touches.length !== 1) {
        reset();
        return;
      }
      if (event.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="slider"], .wb-sel-overlay')) {
        reset();
        return;
      }
      const touch = event.touches[0];
      start = { x: touch.clientX, y: touch.clientY, time: Date.now(), target: event.target };
      lastPoint = { x: touch.clientX, y: touch.clientY };
      swiping = false;
      lockedOut = false;
      this._clearMobileSwipePreview(entry);
    };

    const onMove = (event) => {
      if (!start || lockedOut) return;
      if (event.touches.length !== 1) {
        reset();
        return;
      }
      const touch = event.touches[0];
      const totalDx = touch.clientX - start.x;
      const totalDy = touch.clientY - start.y;
      lastPoint = { x: touch.clientX, y: touch.clientY };
      if (!swiping) {
        if (Math.hypot(totalDx, totalDy) <= 8) return;
        if (Math.abs(totalDx) <= Math.abs(totalDy) * 1.25 || this._hasHorizontalScrollAncestor(start.target, body, totalDx)) {
          lockedOut = true;
          return;
        }
        swiping = true;
      }
      event.preventDefault();
      event.stopPropagation();
      this._setMobileSwipePreview(entry, totalDx);
    };

    const onEnd = (event) => {
      if (!swiping || !start || !lastPoint) {
        reset();
        return;
      }
      event.preventDefault?.();
      event.stopPropagation?.();
      const dir = resolveHorizontalPaneSwipe(lastPoint.x - start.x, lastPoint.y - start.y, Date.now() - start.time);
      if (dir !== 0) {
        reset();
        this._stepMobilePane(dir);
      } else {
        reset({ springBack: true });
      }
    };

    const onCancel = () => { reset(); };

    body.addEventListener('touchstart', onStart, { passive: true });
    body.addEventListener('touchmove', onMove, { passive: false });
    body.addEventListener('touchend', onEnd, { passive: false });
    body.addEventListener('touchcancel', onCancel, { passive: true });
    entry.cleanups.push(() => {
      body.removeEventListener('touchstart', onStart);
      body.removeEventListener('touchmove', onMove);
      body.removeEventListener('touchend', onEnd);
      body.removeEventListener('touchcancel', onCancel);
    });
  }

  _stepMobilePane(direction) {
    if (this.disposed || !this._isMobile() || this.panes.size <= 1) return false;
    const step = direction < 0 ? -1 : 1;
    const sorted = [...this.panes.values()].sort((a, b) => (a.meta?.index ?? 0) - (b.meta?.index ?? 0));
    if (sorted.length <= 1) return false;
    const activeIdx = Math.max(0, sorted.findIndex((item) => item.paneId === this.activePaneId));
    const current = sorted[activeIdx];
    const target = sorted[(activeIdx + step + sorted.length) % sorted.length];
    if (!target || target.paneId === this.activePaneId) return false;
    if (current && !current.isRich) this._dismissMobileKeyboard(current);
    this._closeMobilePaneDrawer();
    this.selectPane(target.paneId);
    const reducedMotion = Boolean(this.global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    if (!reducedMotion && typeof target.el?.animate === 'function') {
      try {
        target.el.animate(
          [
            { transform: `translate3d(${step * 28}px, 0, 0)`, opacity: 0.76 },
            { transform: 'translate3d(0px, 0, 0)', opacity: 1 },
          ],
          { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
      } catch { /* animation optional in jsdom */ }
    }
    return true;
  }

  _mobileMinPanX(entry) {
    if (!entry?.term || !entry.body?.clientWidth) return 0;
    const availW = Math.max(1, entry.body.clientWidth - PANE_PAD_X);
    const cell = this._cellMetrics();
    const contentW = Math.max(1, (entry.term.cols || 80) * cell.width);
    const totalScale = (entry.fitScale || 1) * Math.max(1, entry.userScale || 1);
    return Math.min(0, availW - contentW * totalScale);
  }

  _canMobilePinchReflow(entry) {
    if (this.sizeLease === 'owner') return true;
    if (
      this.sizeLease === 'follow-peer'
      && this._multiClientLayoutSupported
      && this.panes.size > 1
      && entry
      && this._isPaneInputAllowed(entry.paneId)
      && (entry.fitScale || 1) >= 0.99
    ) {
      const target = this._measureMobileTargetGrid(entry);
      const paneCols = entry.meta?.width || entry.term?.cols || 0;
      return Boolean(target && paneCols > 0 && Math.abs(paneCols - target.cols) <= 2);
    }
    return false;
  }

  _syncMobileViewportTransform(entry) {
    const el = entry?.term?.element;
    if (!el) return;
    if (!this._isMobile() || entry.isRich) {
      entry.fitScale = 1;
      entry.userScale = 1;
      entry._pinchReflowActive = false;
      entry.panX = 0;
      entry.panY = 0;
      el.style.transform = '';
      el.style.transformOrigin = '';
      return;
    }
    if (!entry.body?.clientWidth) {
      el.style.transform = '';
      el.style.transformOrigin = '';
      return;
    }
    const availW = Math.max(1, entry.body.clientWidth - PANE_PAD_X);
    const availH = Math.max(1, (entry.body.clientHeight || 200) - PANE_PAD_Y);
    const cell = this._cellMetrics();
    const contentW = Math.max(1, (entry.term.cols || 80) * cell.width);
    const contentH = Math.max(1, (entry.term.rows || 24) * cell.height);
    entry.fitScale = contentW > availW + 1 ? Math.max(0.45, Math.min(1, availW / contentW)) : 1;
    const minUserScale = entry._pinchReflowActive ? 0.5 : 1;
    const userScale = Math.max(minUserScale, Math.min(3, entry.userScale || 1));
    entry.userScale = userScale;
    const totalScale = entry.fitScale * userScale;
    let keyboardOffsetY = 0;
    const keyboardOpen = Boolean(this.global.document?.documentElement?.classList?.contains('mobile-keyboard-open'));
    const rawLift = this._mobileKeyboardLift || 0;
    if (keyboardOpen && rawLift > 0) {
      const buf = entry.term.buffer?.active;
      keyboardOffsetY = computeActiveTerminalKeyboardLift({
        keyboardLift: rawLift,
        rows: entry.term.rows || 24,
        cursorY: buf?.cursorY || 0,
        rowPitch: cell.height,
        terminalFrameHeight: availH,
        altScreen: buf?.type === 'alternate',
      });
    }
    const minPanX = Math.min(0, availW - contentW * totalScale);
    const minPanY = Math.min(0, availH - contentH * totalScale);
    let panY = entry.panY || 0;
    const buf = entry.term.buffer?.active;
    if (minPanY < -1 && buf?.type === 'alternate' && !entry._mobileUserPanY) {
      const cursorBottom = ((buf.cursorY || 0) + 1) * cell.height * totalScale;
      if (cursorBottom + panY > availH) {
        panY = availH - cursorBottom;
      } else if (cursorBottom - cell.height * totalScale + panY < 0) {
        panY = -(cursorBottom - cell.height * totalScale);
      }
    }
    if (Math.abs(totalScale - 1) < 0.005 && !entry.panX && !panY && !keyboardOffsetY) {
      el.style.transform = '';
      el.style.transformOrigin = '';
      return;
    }
    entry.panX = Math.max(minPanX, Math.min(0, entry.panX || 0));
    entry.panY = Math.max(minPanY, Math.min(0, panY));
    const translateY = entry.panY - keyboardOffsetY;
    el.style.transformOrigin = '0 0';
    el.style.transform = `translate3d(${entry.panX.toFixed(1)}px, ${translateY.toFixed(1)}px, 0) scale(${totalScale.toFixed(4)})`;
  }

  fit() {
    this._flipDeferredFit = false;
    this._scheduleNativeGeometry();
    if (this.disposed || this.parked || !this.visible || !this.treeHost.isConnected) {
      this._cancelResizeTimer();
      return;
    }
    const containerBox = readContainerClientSize(this.treeHost);
    if (containerBox.width > 0 && containerBox.height > 0) {
      this._lastFitContainerSize = containerBox;
    }
    if (this._isMobile()) {
      const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
      if (active) this._syncMobileViewportTransform(active);
    } else {
      for (const pane of this.panes.values()) this._syncMobileViewportTransform(pane);
    }
    if (this._passive) {
      this._cancelResizeTimer();
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
      this._cancelBackingResizeTimers();
      this._cancelViewportDemandTimer();
      return;
    }
    this._scheduleViewportDemand();
    if (this._parkedStageSupported && this.status === 'live' && this._hasMeasuredCellMetrics()) {
      const activeEntry = (this.activePaneId && this.panes.get(this.activePaneId)) || null;
      if (this._isMobile() && activeEntry?.meta?.parked === true) {
        this._cancelResizeTimer();
        this._cancelStageLayoutTimer();
        this._cancelStageSplitSizeTimer();
        if (this.sizeLease === 'owner' || this._isPaneInputAllowed(activeEntry.paneId)) {
          const grid = this._measureMobileTargetGrid(activeEntry);
          if (grid && grid.cols >= 2 && grid.rows >= 2) {
            this._scheduleBackingPaneResize(activeEntry.paneId, grid.cols, grid.rows);
          }
        }
        return;
      }
      if (!this._isMobile() && this.stageMode === 'ribbon') {
        const cell = this._cellMetrics();
        const railPx = this._effectiveRailPx();
        for (const pane of this.panes.values()) {
          if (pane.meta?.parked !== true || !pane.el?.isConnected) continue;
          const pw = pane.el.clientWidth || 0;
          const ph = pane.el.clientHeight || 0;
          if (!(pw > 0 && ph > 0)) continue;
          const padX = pane.isRich ? 0 : PANE_PAD_X;
          const padY = pane.isRich ? 0 : PANE_PAD_Y;
          const pCols = Math.max(2, Math.floor(Math.max(cell.width * 2, pw - padX) / cell.width));
          const pRows = Math.max(2, Math.floor(Math.max(cell.height * 2, ph - (railPx + padY)) / cell.height));
          if (this.sizeLease === 'owner' || this._isPaneInputAllowed(pane.paneId)) {
            this._scheduleBackingPaneResize(pane.paneId, pCols, pRows);
          }
        }
      }
      if (!this._isMobile() && !this.soloClient && this._isSpatialFocusMode() && activeEntry?.meta?.parked === true) {
        this._cancelResizeTimer();
        this._cancelStageLayoutTimer();
        this._cancelStageSplitSizeTimer();
        if (this.sizeLease === 'owner' || this._isPaneInputAllowed(activeEntry.paneId)) {
          const grid = this.measureStageTargetGrid();
          if (grid && grid.cols >= 2 && grid.rows >= 2) {
            this._scheduleBackingPaneResize(activeEntry.paneId, grid.cols, grid.rows);
          }
        }
        return;
      }
      if (!this._isMobile() && this.stageMode === 'workplane') {
        // Workplane displays overview sheets; avoid shrinking backing windows or @0 to sheet dimensions.
        this._cancelResizeTimer();
        this._cancelStageLayoutTimer();
        this._cancelStageSplitSizeTimer();
        return;
      }
    }
    if (this.sizeLease !== 'owner' || this._layoutSyncPending) {
      this._cancelResizeTimer();
      this._cancelStageSplitSizeTimer();
      return;
    }
    if (!this.soloClient && this._multiClientLayoutSupported && this.panes.size > 1 && (this._isMobile() || this._isSpatialFocusMode()) && !this.zoomed) {
      this._cancelResizeTimer();
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
      return;
    }
    if (!this._hasMeasuredCellMetrics()) {
      this._cancelResizeTimer();
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
      return;
    }
    if (this._isStageSplit() && this._parkedStageSupported && this.soloClient && this.sizeLease === 'owner' && !this._isMobile()) {
      this._cancelStageLayoutTimer();
      this._scheduleStageSplitPaneSizes();
    } else if (this._isStageSplit() && this._stageLayoutSupported && this.soloClient && this.sizeLease === 'owner' && !this._isMobile()) {
      this._cancelResizeTimer();
      this._scheduleStageLayoutSync();
      return;
    } else {
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
    }
    const cell = this._cellMetrics();
    const { cols: idealCols, rows: idealRows, tileChrome, layoutMetrics } = this._measureWindowGridDetailed(cell);
    if (this.status !== 'live' || idealCols < 2 || idealRows < 2) {
      this._cancelResizeTimer();
      return;
    }
    const viewportEnv = this._viewportEnvelopeKey(cell);
    let cols = idealCols;
    let rows = idealRows;
    // Preserve an already-fitting tmux window within compressible padding on
    // initial mount/refresh and local splits unless a real viewport change occurs.
    if (!this._isMobileSinglePane() && !this.zoomed && this.layoutTree && (!this._settledViewportEnv || this._settledViewportEnv === viewportEnv)) {
      const chrome = tileChrome || this._tileChromeMetrics();
      const metrics = layoutMetrics || measureLayoutMetrics(this.layoutTree, this.panes, cell, this._effectiveRailPx(), chrome);
      const maxCols = Math.max(2, Math.floor(Math.max(cell.width * 2, (this.treeHost.clientWidth - chrome.hostPadX) - metrics.minNetWidthPx) / cell.width));
      const maxRows = Math.max(2, Math.floor(Math.max(cell.height * 2, (this.treeHost.clientHeight - chrome.hostPadY) - metrics.minNetHeightPx) / cell.height));
      if (Number.isInteger(this.windowCols) && this.windowCols <= maxCols && this.windowCols >= idealCols - 2) {
        cols = this.windowCols;
      }
      if (Number.isInteger(this.windowRows) && this.windowRows <= maxRows && this.windowRows >= idealRows - 2) {
        rows = this.windowRows;
      }
    }
    const key = cols + ':' + rows;
    if (cols === this.windowCols && rows === this.windowRows) {
      this._settledViewportEnv = viewportEnv;
      this._cancelResizeTimer();
      return;
    }
    if (key === this.lastRequestedSize) {
      this._cancelResizeTimer();
      return;
    }
    const envKey = this._fitEnvelopeKey(cell);
    if (envKey !== this._resizeHistoryEnv) {
      this._resizeHistoryEnv = envKey;
      this._resizeHistory.clear();
    }
    if (this._resizeHistory.has(key) || this._resizeHistory.size >= 3) {
      this._cancelResizeTimer();
      return;
    }
    this._cancelResizeTimer();
    this.resizeTimer = this.global.setTimeout(() => {
      this.resizeTimer = null;
      if (this.disposed || this.parked || !this.visible || this.status !== 'live' || this.sizeLease !== 'owner' || this._layoutSyncPending) return;
      if (this._send({ type: 'resize-window', cols, rows })) {
        this.lastRequestedSize = key;
        this._resizeHistory.add(key);
      }
    }, 40);
  }

  _cancelStableFit() {
    this._stableFitScheduler?.cancel?.();
  }

  _scheduleStableRevealFit() {
    if (this.disposed || this.parked || !this.visible) return;
    if (!this._stableFitScheduler) {
      this._stableFitScheduler = createStableGridScheduler({
        requestFrame: typeof this.global.requestAnimationFrame === 'function'
          ? fn => this.global.requestAnimationFrame(fn)
          : fn => this.global.setTimeout(fn, 16),
        cancelFrame: typeof this.global.cancelAnimationFrame === 'function'
          ? id => this.global.cancelAnimationFrame(id)
          : id => this.global.clearTimeout(id),
        measure: () => {
          if (this.disposed || this.parked || !this.visible || !this.treeHost.isConnected) return null;
          const box = readContainerClientSize(this.treeHost);
          return box.width > 0 && box.height > 0 ? box : null;
        },
        onStable: () => {
          if (!this.disposed && !this.parked && this.visible) {
            this.fit();
          }
        },
      });
    }
    this._stableFitScheduler.schedule();
  }

  _fitOnReveal() {
    if (this.disposed || this.parked || !this.visible || !this.treeHost.isConnected) {
      this._cancelResizeTimer();
      this._cancelStableFit();
      return;
    }
    const currentBox = readContainerClientSize(this.treeHost);
    if (this._lastFitContainerSize
      && currentBox.width > 0 && currentBox.height > 0
      && !containerClientSizeChanged(this._lastFitContainerSize, currentBox)) {
      this._cancelStableFit();
      if (this._isMobile()) {
        const active = (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
        if (active) this._syncMobileViewportTransform(active);
      } else {
        for (const pane of this.panes.values()) this._syncMobileViewportTransform(pane);
      }
      return;
    }
    this._scheduleStableRevealFit();
  }

  _isPaneScrollObservable(entry) {
    return Boolean(
      entry
      && !entry.isRich
      && entry.term
      && entry.hydrated
      && !entry.restoring
      && !this.parked
      && this.visible
      && entry.el?.isConnected,
    );
  }

  _isPendingZoomForPane(paneId) {
    return Boolean(
      this._pendingZoomTarget
      && Date.now() < this._pendingZoomTarget.until
      && (!this._pendingZoomTarget.paneId || this._pendingZoomTarget.paneId === paneId),
    );
  }

  _hasValidLockedScrollAnchor(entry) {
    const anchor = entry?.scrollAnchor;
    if (!anchor?.locked) return false;
    if (
      anchor.lockUntil > 0
      && Date.now() >= anchor.lockUntil
      && entry.el?.isConnected
      && !this.parked
      && this.visible
      && !this._isPendingZoomForPane(entry.paneId)
    ) {
      entry.scrollAnchor = { ...anchor, locked: false, lockUntil: 0 };
      return false;
    }
    return true;
  }

  _capturePaneScrollAnchor(entry, { lock = false, lockMs = 0, force = false } = {}) {
    if (!entry || entry.isRich || !entry.term || entry.restoring) return null;
    const buf = entry.term.buffer?.active;
    const hasBufferData = Boolean(entry.everHydrated || entry.hydrated || (buf && Number(buf.baseY) > 0));
    if (!hasBufferData) return null;
    if (!force && this._hasValidLockedScrollAnchor(entry)) {
      return entry.scrollAnchor;
    }
    if (!force && !entry.el?.isConnected) {
      return entry.scrollAnchor || null;
    }
    const anchor = captureTerminalScrollAnchor(entry.term, {
      locked: lock,
      lockUntil: lock && lockMs > 0 ? Date.now() + lockMs : 0,
    });
    if (anchor) entry.scrollAnchor = anchor;
    return anchor;
  }

  _captureConnectedPaneScrollAnchors(opts = {}) {
    for (const entry of this.panes.values()) {
      if (!entry.isRich && entry.el?.isConnected) {
        this._capturePaneScrollAnchor(entry, opts);
      }
    }
  }

  _withSuppressedScrollHooks(entry, fn) {
    if (!entry) return fn();
    entry._suppressScrollHooks = (entry._suppressScrollHooks || 0) + 1;
    try {
      return fn();
    } finally {
      entry._suppressScrollHooks = Math.max(0, (entry._suppressScrollHooks || 1) - 1);
      const buf = entry.term?.buffer?.active;
      if (buf) {
        entry._lastScrollState = { baseY: Number(buf.baseY) || 0, viewportY: Number(buf.viewportY) || 0 };
      }
    }
  }

  _applyPaneScrollAnchor(entry, anchor, { cols = entry?.term?.cols || 0, rows = entry?.term?.rows || 0 } = {}) {
    const nextBuf = entry?.term?.buffer?.active;
    if (!anchor || !nextBuf || nextBuf.type === 'alternate') return false;
    const targetY = resolveRestoredViewportY(anchor, nextBuf, cols, rows);
    if (targetY == null) {
      syncXtermViewportScroll(entry.term);
      return false;
    }
    return this._withSuppressedScrollHooks(entry, () => restoreTerminalScroll(entry.term, targetY, anchor.atBottom));
  }

  _expectedZoomedPaneGrid() {
    if (Number.isInteger(this.windowCols) && this.windowCols >= 2 && Number.isInteger(this.windowRows) && this.windowRows >= 2) {
      const borderRows = Number.isInteger(this._zoomBorderRows) ? this._zoomBorderRows : 0;
      return { cols: this.windowCols, rows: Math.max(2, this.windowRows - borderRows) };
    }
    return null;
  }

  _shouldSkipOffstageLayoutResize(entry, meta) {
    if (!entry) return false;
    if (entry.el?.closest?.('.seam-stage-ghost')) return true;
    // Under Option C2, parked panes occupy full-size backing windows so their
    // dimensions are real and should sync cleanly to xterm instead of being skipped.
    if (this._parkedStageSupported && entry.meta?.parked === true) {
      return false;
    }
    if (this._isMobileSinglePane() && entry.paneId !== this.activePaneId) {
      return true;
    }
    if (this._isSpatialFocusMode() && !this._isMobileSinglePane() && this.panes.size > 1 && !containsStagePane(this.stageGroup, entry.paneId)) {
      return true;
    }
    if (this._pendingZoomTarget?.value === true && this._isPendingZoomForPane(entry.paneId) && meta
      && Number.isInteger(this.windowCols) && Number.isInteger(this.windowRows)) {
      const borderRows = Number.isInteger(this._zoomBorderRows) ? this._zoomBorderRows : 0;
      const expectedRows = Math.max(2, this.windowRows - borderRows);
      if (meta.width < this.windowCols || meta.height < expectedRows - 1) return true;
    }
    return false;
  }

  _syncVisiblePaneRenderer(entry) {
    if (this.disposed || this.parked || !this.visible || !entry || entry.isRich || !entry.term) return;
    if (!entry.el?.isConnected || entry.el.closest?.('.seam-stage-ghost')) return;
    forceRepaintThroughRenderPause(entry.term);
    repairPaneWebglCanvasDpr(entry.term);
    syncXtermViewportScroll(entry.term);
  }

  _resizePaneTerminal(entry, cols, rows) {
    if (!entry?.term || (entry.term.cols === cols && entry.term.rows === rows)) return;
    const prevCols = entry.term.cols;
    const observable = this._isPaneScrollObservable(entry);
    const anchor = observable ? this._capturePaneScrollAnchor(entry, { lock: true, lockMs: 1500 }) : null;
    this._withSuppressedScrollHooks(entry, () => {
      entry.term.resize(cols, rows);
      if (anchor && observable && (anchor.atBottom || prevCols !== cols)) {
        const targetY = resolveRestoredViewportY(anchor, entry.term.buffer?.active, cols, rows);
        if (targetY != null) restoreTerminalScroll(entry.term, targetY, anchor.atBottom);
        else syncXtermViewportScroll(entry.term);
      } else {
        syncXtermViewportScroll(entry.term);
      }
    });
    this._syncVisiblePaneRenderer(entry);
  }

  _finalizeTreeScroll(preRenderScroll) {
    if (!preRenderScroll) return;
    for (const entry of this.panes.values()) {
      if (entry.isRich || !entry.term) continue;
      const prev = preRenderScroll.get(entry.paneId);
      const nowConnected = Boolean(entry.el?.isConnected);
      if (prev?.connected && !nowConnected) {
        if (!this._hasValidLockedScrollAnchor(entry)) {
          const anchor = prev.anchor || (entry.everHydrated && !entry.restoring ? captureTerminalScrollAnchor(entry.term) : null);
          if (anchor) entry.scrollAnchor = { ...anchor, locked: true, lockUntil: 0 };
        }
      } else if (!prev?.connected && nowConnected) {
        syncXtermViewportScroll(entry.term);
        if (
          entry.scrollAnchor
          && !entry.restoring
          && !this._isPendingZoomForPane(entry.paneId)
          && (entry.scrollAnchor.cols === 0 || entry.scrollAnchor.cols === entry.term.cols)
        ) {
          this._applyPaneScrollAnchor(entry, entry.scrollAnchor);
          entry.scrollAnchor = { ...entry.scrollAnchor, locked: false, lockUntil: 0 };
        }
      }
    }
  }

  _captureParkedScroll() {
    for (const pane of this.panes.values()) {
      if (pane.isRich) {
        const snap = [];
        if (pane.body?.isConnected) {
          if (pane.body.scrollTop > 0 || pane.body.scrollLeft > 0) {
            snap.push([pane.body, pane.body.scrollTop, pane.body.scrollLeft]);
          }
          const candidates = pane.body.querySelectorAll?.(RICH_TILE_SCROLL_SELECTOR) || [];
          for (const node of candidates) {
            if (node.scrollTop > 0 || node.scrollLeft > 0) {
              snap.push([node, node.scrollTop, node.scrollLeft]);
            }
          }
        }
        pane._parkedTileScroll = snap.length ? snap : null;
        continue;
      }
      pane._parkedScrollAnchor = this._capturePaneScrollAnchor(pane, { lock: true });
    }
  }

  _restoreParkedScroll() {
    const apply = () => {
      if (this.disposed || this.parked) return;
      for (const pane of this.panes.values()) {
        if (pane.isRich) {
          const snap = pane._parkedTileScroll;
          if (!Array.isArray(snap)) continue;
          for (const [node, top, left] of snap) {
            if (node?.isConnected && pane.body?.contains?.(node)) {
              node.scrollTop = top;
              node.scrollLeft = left;
            }
          }
          continue;
        }
        if (pane.restoring) continue;
        if (pane._parkedScrollAnchor && pane.el?.isConnected) {
          this._applyPaneScrollAnchor(pane, pane._parkedScrollAnchor);
        } else if (pane.el?.isConnected && pane.term) {
          syncXtermViewportScroll(pane.term);
        }
      }
    };
    const clearAndUnlock = () => {
      for (const pane of this.panes.values()) {
        pane._parkedTileScroll = null;
        pane._parkedScrollAnchor = null;
        if (
          !pane.restoring
          && pane.el?.isConnected
          && pane.scrollAnchor?.locked
          && !this._isPendingZoomForPane(pane.paneId)
          && !(pane.scrollAnchor.lockUntil > Date.now())
        ) {
          pane.scrollAnchor = { ...pane.scrollAnchor, locked: false, lockUntil: 0 };
        }
      }
    };
    apply();
    const raf = this.global.requestAnimationFrame;
    if (typeof raf === 'function') {
      raf(() => {
        apply();
        clearAndUnlock();
      });
    } else {
      clearAndUnlock();
    }
  }

  _hasUnsyncedVisiblePane() {
    if (!this.panes.size) return false;
    const isSpatialSplit = this._isStageSplit();
    const isMobileSingle = this._isMobileSinglePane();
    const visibleSet = isMobileSingle
      ? new Set(this.activePaneId ? [this.activePaneId] : [])
      : (isSpatialSplit
        ? new Set(this._stagePaneIds())
        : (this._isSpatialFocusMode() || this.zoomed ? new Set(this.activePaneId ? [this.activePaneId] : []) : null));
    for (const pane of this.panes.values()) {
      if (pane.isRich) continue;
      if (visibleSet && !visibleSet.has(pane.paneId)) continue;
      if (!pane.hydrated && !pane.restoring && !pane._pendingSnapshot) return true;
    }
    return false;
  }

  _flushDirtyParkedVisuals() {
    if (this.disposed || this.parked || !this.visible) return;
    const dirtyAgent = this._dirtyAgentVisualsWhileParked;
    const dirtyCards = this._dirtySpatialCardsWhileParked;
    this._dirtyAgentVisualsWhileParked = false;
    this._dirtySpatialCardsWhileParked = false;
    if (dirtyAgent) {
      this._syncAgentVisuals();
      return;
    }
    if (dirtyCards) {
      this._refreshSpatialCards({ deferDuringFlip: true });
    }
  }

  setParked(parked, { exitTransition = null, enterTransition = null } = {}) {
    const next = Boolean(parked);
    if (this.disposed || this.parked === next) return;
    const reducedMotion = Boolean(this.global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    this.nativeFocusRequest = null;
    this.nativeKeyboardPane = null;
    if (next) {
      if (this.nativeGeometryTimer != null) {
        if (typeof this.global.cancelAnimationFrame === 'function') this.global.cancelAnimationFrame(this.nativeGeometryTimer);
        else this.global.clearTimeout(this.nativeGeometryTimer);
        this.nativeGeometryTimer = null;
      }
      if (this._windowSlideAnim && typeof this._windowSlideAnim.cancel === 'function') {
        this._windowSlideAnim.cancel();
        this._windowSlideAnim = null;
      }
      const exitSpec = (exitTransition && this.nativeTerminal && this.nativeTransitions && !reducedMotion)
        ? this._buildWindowSlideTransition({ dir: exitTransition.dir || 1, kind: 'exit' })
        : null;
      this.parked = true;
      this._closeMobilePaneDrawer();
      this._observeNativeGeometry();
      this._syncNativeGeometry(exitSpec ? { transition: exitSpec.transition, forceExitPark: true } : undefined);
      this._captureParkedScroll();
      this._flushDeferredFlipSnapshots();
      this._cancelResizeTimer();
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
      this._cancelBackingResizeTimers();
      this._cancelViewportDemandTimer();
      this._cancelWingSettleTimer();
      if (this._wingHoverFrozen) {
        this._wingHoverFrozen = false;
        this._wingOrderCtrl.unfreeze();
        this._dirtySpatialCardsWhileParked = true;
      }
      this._cancelStableFit();
      this._lastViewportDemandSig = null;
      const box = readContainerClientSize(this.treeHost);
      if (box.width > 0 && box.height > 0) this._lastFitContainerSize = box;
      for (const pane of this.panes.values()) {
        this._trimInactivePaneScrollback(pane);
      }
      this._retainHiddenWebglAddons();
      if (this.ws?.readyState === 1 && this.visible) {
        this._send({ type: 'visibility', visible: true, background: true });
      }
      return;
    }
    this.parked = false;
    this._switchNativeRenderer(!this._isMobile() && nativeTerminalAvailable(this.global));
    this._observeNativeGeometry();
    const enterSpec = (enterTransition && this.nativeTerminal && this.nativeTransitions && !reducedMotion && this.visible)
      ? this._buildWindowSlideTransition({ dir: enterTransition.dir || 1, kind: 'enter' })
      : null;
    if (enterSpec) {
      this._seedNativeRestBoxes(enterSpec.restBoxes, enterSpec.transition.durationMs);
      this._syncNativeGeometry({ transition: enterSpec.transition });
      this._playNativeWindowEnterAnimation(enterTransition.dir || 1, {
        durationMs: enterSpec.transition.durationMs,
        restBoxes: enterSpec.restBoxes,
      });
    } else {
      this._syncNativeGeometry();
    }
    this._cancelStableFit();
    if (this.ws?.readyState === 1 && this.visible) {
      this._send({
        type: 'visibility',
        visible: true,
        background: false,
        ...(this._passive ? { passive: true } : {}),
      });
      if (this._hasUnsyncedVisiblePane()) {
        this._lastFocusSig = null;
        this._reportPaneFocus();
      }
    }
    this._restoreRetainedWebglAndRepaint();
    this._fitOnReveal();
    this._restoreParkedScroll();
    this._emitPanesChanged();
    this._flushDirtyParkedVisuals();
    this.syncAttention();
    if (!this._passive) {
      this._lastViewportDemandSig = null;
      this._scheduleViewportDemand();
    }
    if (this.status === 'live') {
      if (this._isMobile()) {
        this._syncMobileZoom();
      } else if (this._isSpatialFocusMode()) {
        this._syncStageZoom();
        if (this._isStageSplit()) this._scheduleStageLayoutSync({ immediate: true });
      }
    }
    if (!this.ws && this.visible && this.rendererPrepared && !this.retryTimer && !['detached', 'exited', 'invalid'].includes(this.status)) {
      this._connect();
    }
  }

  setVisible(visible) {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) this._switchNativeRenderer(!this._isMobile() && nativeTerminalAvailable(this.global));
    else {
      this._closeMobilePaneDrawer();
      if (!this.parked) this._captureParkedScroll();
      this.nativeFocusRequest = null;
      this.nativeKeyboardPane = null;
    }
    this._observeNativeGeometry();
    this._syncNativeGeometry();
    if (!visible) {
      this._flushDeferredFlipSnapshots();
      this._cancelStableFit();
      this._cancelStageSplitSizeTimer();
      this._cancelBackingResizeTimers();
      this._retainHiddenWebglAddons();
    }
    if (this.ws?.readyState === 1) {
      this._send({
        type: 'visibility',
        visible,
        ...(visible && this.parked ? { background: true } : {}),
        ...(visible && !this.parked && this._passive ? { passive: true } : {}),
      });
    }
    if (visible && !this.parked) {
      if (this.ws?.readyState === 1 && this._hasUnsyncedVisiblePane()) {
        this._lastFocusSig = null;
        this._reportPaneFocus();
      }
      this._restoreRetainedWebglAndRepaint();
      this._fitOnReveal();
      this._restoreParkedScroll();
      this._flushDirtyParkedVisuals();
      this.syncAttention();
      if (!this._passive) {
        this._lastViewportDemandSig = null;
        this._scheduleViewportDemand();
      }
      if (this.status === 'live') {
        if (this._isMobile()) {
          this._syncMobileZoom();
        } else if (this._isSpatialFocusMode()) {
          this._syncStageZoom();
          if (this._isStageSplit()) this._scheduleStageLayoutSync({ immediate: true });
        }
      }
      if (!this.ws && this.rendererPrepared && !this.retryTimer) this._connect();
    }
  }

  setActivity(state) {
    if (this.disposed || (state !== 'active' && state !== 'passive')) return;
    const nextPassive = state === 'passive';
    if (this._passive === nextPassive) return;
    this._passive = nextPassive;
    if (nextPassive) {
      this._cancelResizeTimer();
      this._cancelStageLayoutTimer();
      this._cancelStageSplitSizeTimer();
      this._cancelBackingResizeTimers();
      this._cancelViewportDemandTimer();
      this._lastViewportDemandSig = null;
    }
    if (this.ws?.readyState === 1 && this.visible && !this.parked) {
      this._send({ type: 'activity', state });
    }
    if (!nextPassive && this.visible && !this.parked && this.status === 'live') {
      this._lastViewportDemandSig = null;
      this._scheduleViewportDemand();
      if (this._isMobile()) this._syncMobileZoom();
      this.fit();
    }
  }

  _openMobileKeyboard(entry) {
    const target = entry || (this.activePaneId && this.panes.get(this.activePaneId)) || this.panes.values().next().value;
    if (!target?.term) return false;
    const doc = this.global.document;
    const ta = target.term.textarea;
    if (ta) {
      if (doc?.activeElement === ta && !doc.documentElement?.classList?.contains('mobile-keyboard-open')) {
        ta.blur();
      }
      ta.removeAttribute('inputmode');
    }
    target.term.focus();
    return true;
  }

  _dismissMobileKeyboard(entry = null) {
    const doc = this.global.document;
    const panes = entry ? [entry] : [...this.panes.values()];
    for (const pane of panes) {
      const ta = pane?.term?.textarea;
      if (!ta) continue;
      ta.setAttribute('inputmode', 'none');
      if (doc?.activeElement === ta) {
        ta.blur();
      }
    }
  }

  focus(paneId = this.activePaneId) {
    if (this.disposed) return;
    const target = (paneId && this.panes.get(paneId)) || this.panes.values().next().value;
    if (this.nativeTerminal && !this.parked && this.visible) {
      if (target && !target.nativePlaceholder) return;
      this.nativeFocusRequest = target?.paneId || this.target.paneId || true;
      this._scheduleNativeGeometry();
      return;
    }
    if (!target?.term) return;
    if (this._isMobile()) {
      this._openMobileKeyboard(target);
      return;
    }
    target.term.focus();
  }

  setFontSize(size) {
    if (this.disposed) return;
    const mobile = !!this.global.MobileUI?.isMobile();
    const nextSize = Math.max(mobile ? 11 : 8, Math.min(22, Math.round(size)));
    const baseFont = this.global.Theme?.getTerminalTypography?.()?.fontSize || (mobile ? 13 : 14);
    this.fontDelta = Math.max(-8, Math.min(8, nextSize - baseFont));
    this.fontSize = nextSize;
    for (const pane of this.panes.values()) {
      if (!pane.term) continue;
      pane.term.options.fontSize = this.fontSize;
      pane.term.clearTextureAtlas?.();
    }
    this.onFontDelta(this.fontDelta);
    this.onFontSize(this.fontSize);
    this._resetResizeGuard();
    this.fit();
  }

  copy(text) {
    if (this.global._copyToClipboard) this.global._copyToClipboard(text);
    else this.global.navigator.clipboard?.writeText(text).catch(() => {});
  }

  _installCompositionGuard(entry) {
    const area = entry.term.textarea;
    if (!area) return;
    for (const [key, value] of Object.entries({ autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'send' })) {
      area.setAttribute(key, value);
    }
    if (this._isMobile() && this.global.document?.activeElement !== area) {
      area.setAttribute('inputmode', 'none');
    }
    const deferredNewline = createImeDeferredNewlineTracker({
      globalObj: this.global,
      getKittyFlags: () => entry.kittyTracker?.flags || 0,
      getModifyOtherKeys: () => entry.kittyTracker?.modifyOtherKeys || 0,
      sendInput: (seq) => this.send(seq, true, entry.paneId),
    });
    const onBlur = () => {
      entry.composing = false;
      if (this._isMobile()) area.setAttribute('inputmode', 'none');
    };
    const onStart = () => { entry.composing = true; entry.imeSent = false; entry.imeText = ''; };
    const onEnd = (event) => {
      entry.composing = false;
      entry.imeText = event.data || '';
      entry.imeSent = false;
      entry.imeUntil = Date.now() + (/Android/i.test(this.global.navigator.userAgent) ? 300 : 150);
      deferredNewline.onCompositionEnd();
      this.global.clearTimeout(entry.imeTimer);
      entry.imeTimer = this.global.setTimeout(() => { if (!this.disposed) area.value = ''; }, 120);
    };
    const onKeyDown = (event) => {
      if (!(entry.composing || event.isComposing)) return;
      if (event.key === 'Enter' || event.keyCode === 13) {
        deferredNewline.captureComposingKeydown(event);
        event.stopPropagation();
        event.preventDefault();
      } else if (event.key === 'Backspace' || event.keyCode === 8) event.stopPropagation();
    };
    area.addEventListener('blur', onBlur);
    area.addEventListener('compositionstart', onStart);
    area.addEventListener('compositionend', onEnd);
    area.addEventListener('keydown', onKeyDown, true);
    entry.cleanups.push(() => {
      deferredNewline.dispose();
      this.global.clearTimeout(entry.imeTimer);
      area.removeEventListener('blur', onBlur);
      area.removeEventListener('compositionstart', onStart);
      area.removeEventListener('compositionend', onEnd);
      area.removeEventListener('keydown', onKeyDown, true);
    });
  }

  _duplicateComposition(entry, data) {
    if (!(entry.imeUntil > Date.now())) return false;
    if (data === '\r') return true;
    if (entry.imeText && data === entry.imeText) {
      if (entry.imeSent) return true;
      entry.imeSent = true;
    }
    return false;
  }

  _tryActivateMobileLink(entry, tapCell) {
    if (!entry?.term || !tapCell) return false;
    const { term } = entry;
    const source = { serverId: this.target.serverId, paneId: entry.paneId };
    const osc8Uri = readOsc8UriAtCell(term, tapCell.col, tapCell.row);
    if (osc8Uri) {
      const parsed = this.global.LinkDetect?.parseHyperlink?.(osc8Uri);
      if (parsed?.kind === 'web' && parsed.href && /^https?:\/\//i.test(parsed.href)) {
        this.global.open?.(parsed.href, '_blank', 'noopener,noreferrer');
        return true;
      }
      if (parsed?.kind === 'file') {
        if (this.global.FilePreview?.activateHit) {
          this.global.FilePreview.activateHit(parsed, entry.paneId, source);
          return true;
        }
        if (this.global.FilePreview?.openFile) {
          this.global.FilePreview.openFile(parsed.text, entry.paneId, {
            lineRef: parsed.lineRef,
            markdownFragment: parsed.fragment || null,
            source,
          });
          return true;
        }
      }
      if (parsed?.kind === 'other') {
        this.global._showToast?.('面板不打开 ' + parsed.text + ': 链接');
        return true;
      }
      if (/^https?:\/\//i.test(osc8Uri)) {
        this.global.open?.(osc8Uri, '_blank', 'noopener,noreferrer');
        return true;
      }
      if (/^file:\/\//i.test(osc8Uri)) {
        let rawPath = osc8Uri.replace(/^file:\/\//i, '');
        let lineRef = null;
        let markdownFragment = null;
        const hashIdx = rawPath.indexOf('#');
        if (hashIdx >= 0) {
          const frag = rawPath.slice(hashIdx + 1);
          rawPath = rawPath.slice(0, hashIdx);
          const lineMatch = /^L(\d+)(?:-L?\d+)?$/i.exec(frag);
          if (lineMatch) {
            const parsedLine = Number(lineMatch[1]);
            if (parsedLine > 0) lineRef = parsedLine;
          } else if (frag) {
            try { markdownFragment = decodeURIComponent(frag); } catch { markdownFragment = frag; }
          }
        }
        let filePath = rawPath;
        try { filePath = decodeURIComponent(rawPath); } catch { /* keep rawPath if malformed percent sequence */ }
        if (this.global.FilePreview?.activateHit) {
          this.global.FilePreview.activateHit(
            { kind: 'file', text: filePath, lineRef, fragment: markdownFragment },
            entry.paneId,
            source,
          );
          return true;
        }
        if (this.global.FilePreview?.openFile) {
          this.global.FilePreview.openFile(filePath, entry.paneId, { lineRef, markdownFragment, source });
          return true;
        }
      }
    }
    if (this.global.FilePreview?.hitTest && this.global.FilePreview?.activateHit) {
      const viewportY = term.buffer?.active?.viewportY || 0;
      const viewportRow = Math.max(0, tapCell.row - viewportY);
      const tapLine = term.buffer?.active?.getLine?.(tapCell.row)?.translateToString?.(true) || '';
      const hit = this.global.FilePreview.hitTest(tapLine, tapCell.col, term, viewportRow);
      if (hit) {
        this.global.FilePreview.activateHit(hit, entry.paneId, source);
        return true;
      }
    }
    return false;
  }

  _installTouchSelection(entry) {
    const { body, term } = entry;
    let origin, lastTouch, anchor, selecting = false, scrolling = false, panning = false, swiping = false, swipeStart = null, pinch = null, suppressClick = false;
    let moved = false, gestureBlocked = false, hadMultiTouch = false, suppressMouseUntil = 0;
    let accumPx = 0, velocity = 0, lastMoveTime = 0, stopMomentum = () => {}, lastPoint = { x: 0, y: 0 }, lastTap = null;
    const clearHold = () => { this.global.clearTimeout(entry.holdTimer); entry.holdTimer = null; };
    const clearSwipePreview = (opts) => this._clearMobileSwipePreview(entry, opts);
    const expandWordAt = (line, col, cols) => {
      const isWordChar = (ch) => /[\p{L}\p{N}_./\\:~-]/u.test(ch || '');
      if (line && typeof this.global.Intl?.Segmenter === 'function' && typeof line.getCell === 'function') {
        const glyphs = [];
        for (let c = 0; c < cols;) {
          const cell = line.getCell(c);
          if (!cell?.getChars || !cell?.getWidth) break;
          const w = cell.getWidth();
          if (w <= 0) { c++; continue; }
          const ch = cell.getChars() || ' ';
          glyphs.push({ text: ch, start: c, end: c + w - 1 });
          c += w;
        }
        if (glyphs.length) {
          const map = [];
          let text = '';
          for (const g of glyphs) {
            for (let k = 0; k < g.text.length; k++) map.push(g);
            text += g.text;
          }
          const segmenter = new this.global.Intl.Segmenter(undefined, { granularity: 'grapheme' });
          const segs = Array.from(segmenter.segment(text), (s) => ({
            text: s.segment,
            start: map[s.index].start,
            end: map[s.index + s.segment.length - 1].end,
          }));
          const idx = segs.findIndex((s) => s.start <= col && col <= s.end);
          if (idx >= 0 && isWordChar(segs[idx].text)) {
            let leftIdx = idx, rightIdx = idx;
            while (leftIdx > 0 && isWordChar(segs[leftIdx - 1].text)) leftIdx--;
            while (rightIdx + 1 < segs.length && isWordChar(segs[rightIdx + 1].text)) rightIdx++;
            return { left: segs[leftIdx].start, right: segs[rightIdx].end };
          }
          if (idx >= 0) return { left: segs[idx].start, right: segs[idx].end };
        }
      }
      const word = (c) => isWordChar(line?.getCell?.(c)?.getChars());
      let left = col, right = col;
      if (word(left)) {
        while (left > 0 && word(left - 1)) left--;
        while (right < cols - 1 && word(right + 1)) right++;
      }
      return { left, right };
    };
    const scrollBottomBtn = this.global.document.createElement('button');
    scrollBottomBtn.type = 'button';
    scrollBottomBtn.className = 'wb-scroll-bottom';
    scrollBottomBtn.textContent = '↓ 底部';
    scrollBottomBtn.hidden = true;

    const position = (touch) => {
      const screen = term.element?.querySelector?.('.xterm-screen') || term.element;
      const rect = screen?.getBoundingClientRect?.();
      if (!rect?.width || !rect?.height) return null;
      return {
        col: Math.max(0, Math.min(term.cols - 1, Math.floor((touch.clientX - rect.left) * term.cols / rect.width))),
        row: (term.buffer?.active?.viewportY || 0) + Math.max(0, Math.min(term.rows - 1, Math.floor((touch.clientY - rect.top) * term.rows / rect.height))),
      };
    };

    const selectionOverlay = createMobileSelectionOverlay({
      entry,
      globalObj: this.global,
      pointToCell: position,
      onCopy: (text) => this.copy(text),
      onClear: () => { suppressClick = false; selecting = false; },
    });
    entry.selectionOverlay = selectionOverlay;

    const syncScrollBottom = () => {
      if (!this._lastMobileMode) return;
      const buf = term.buffer?.active;
      const scrolledUp = Boolean(
        buf
        && buf.type !== 'alternate'
        && Number(buf.baseY) > 0
        && Number(buf.viewportY) < Number(buf.baseY),
      );
      scrollBottomBtn.hidden = !scrolledUp;
      selectionOverlay.reposition();
    };
    scrollBottomBtn.addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation();
      stopMomentum();
      entry.scrollAnchor = null;
      term.scrollToBottom?.();
      syncXtermViewportScroll(term);
      syncScrollBottom();
    });
    entry.el.append(scrollBottomBtn);
    const onScrollSub = term.onScroll?.(syncScrollBottom);
    const onParsedSub = term.onWriteParsed?.(syncScrollBottom);

    const applyScrollLines = (lines, clientX, clientY) => {
      if (!lines || this.disposed) return;
      const screen = term.element?.querySelector?.('.xterm-screen') || term.element;
      const screenRect = screen?.getBoundingClientRect?.();
      const pt = position({ clientX, clientY });
      const cellForScroll = pt
        ? { col: pt.col, row: Math.max(0, pt.row - (term.buffer?.active?.viewportY || 0)) }
        : { col: 0, row: 0 };
      const pixelX = screenRect ? Math.max(0, clientX - screenRect.left) : 0;
      const pixelY = screenRect ? Math.max(0, clientY - screenRect.top) : 0;
      const seq = encodeMobileTouchScrollInput({
        term,
        trackedModes: entry.mobileModes,
        lines,
        cell: cellForScroll,
        pixelX,
        pixelY,
      });
      if (seq) {
        this._sendInput(entry.paneId, seq, false);
        return;
      }
      entry.scrollAnchor = null;
      term.scrollLines?.(lines);
      syncScrollBottom();
    };
    const dismissStaleKeyboard = () => {
      if (!this.global.document?.documentElement?.classList?.contains('mobile-keyboard-open')) {
        this._dismissMobileKeyboard(entry);
      }
    };
    const onStart = (event) => {
      if (!this._isMobile() || event.target.closest?.('.wb-sel-overlay, .wb-touch-copy, .wb-scroll-bottom, .wb-history-pill, .seam-pane-takeover')) return;
      if (event.touches.length >= 2) {
        hadMultiTouch = true;
        gestureBlocked = true;
        lastTap = null;
        clearHold(); stopMomentum(); origin = null; lastTouch = null; scrolling = false; panning = false; swiping = false; swipeStart = null; selecting = false;
        clearSwipePreview();
        dismissStaleKeyboard();
        if (selectionOverlay.isActive()) selectionOverlay.clear();
        event.preventDefault?.();
        event.stopPropagation?.();
        if (event.touches.length === 2) {
          const [t1, t2] = event.touches;
          const reflow = this._canMobilePinchReflow(entry);
          const bounds = resolvePinchScaleBounds(this.fontSize, { reflow });
          entry._pinchReflowActive = reflow;
          pinch = {
            startDist: Math.max(1, Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)),
            startScale: Math.max(bounds.min, Math.min(bounds.max, entry.userScale || 1)),
            mode: reflow ? 'reflow' : 'visual',
            minScale: bounds.min,
            maxScale: bounds.max,
          };
        }
        return;
      }
      if (event.touches.length !== 1) return;
      clearHold();
      const wasMomentum = Boolean(stopMomentum());
      moved = false; selecting = false; scrolling = false; panning = false; swiping = false; accumPx = 0; velocity = 0;
      clearSwipePreview();
      gestureBlocked = wasMomentum || hadMultiTouch;
      if (wasMomentum) dismissStaleKeyboard();
      if (selectionOverlay.isActive()) selectionOverlay.clear();
      const touch = event.touches[0];
      const now = Date.now();
      if (lastTap && now - lastTap.time < 280 && Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) < 24) {
        lastTap = null;
        if ((entry.userScale || 1) > 1.02 || entry.panX || entry.panY) {
          gestureBlocked = true;
          entry.userScale = 1;
          entry.panX = 0;
          entry.panY = 0;
          this._syncMobileViewportTransform(entry);
        }
      } else {
        lastTap = { x: touch.clientX, y: touch.clientY, time: now };
      }
      origin = { x: touch.clientX, y: touch.clientY };
      swipeStart = { x: touch.clientX, y: touch.clientY, time: now };
      lastTouch = { x: touch.clientX, y: touch.clientY };
      lastPoint = { x: touch.clientX, y: touch.clientY };
      lastMoveTime = now;
      anchor = position(touch);
      if (!anchor) return;
      entry.holdTimer = this.global.setTimeout(() => {
        if (this.disposed || !anchor || scrolling || panning || swiping || pinch || moved || gestureBlocked) return;
        selecting = true; suppressClick = true; gestureBlocked = true; lastTap = null;
        dismissStaleKeyboard();
        this.global.navigator?.vibrate?.(20);
        const line = term.buffer.active.getLine(anchor.row);
        const { left, right } = expandWordAt(line, anchor.col, term.cols);
        anchor = { row: anchor.row, col: left };
        selectionOverlay.show({ row: anchor.row, col: left }, { row: anchor.row, col: right });
      }, 450);
    };
    const onMove = (event) => {
      if (pinch && event.touches.length === 2) {
        gestureBlocked = true;
        clearHold();
        event.preventDefault();
        event.stopPropagation();
        const [t1, t2] = event.touches;
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        entry.userScale = Math.max(pinch.minScale, Math.min(pinch.maxScale, pinch.startScale * (dist / pinch.startDist)));
        this._syncMobileViewportTransform(entry);
        return;
      }
      if (!origin || event.touches.length !== 1) {
        clearHold();
        if (event.touches.length > 1) {
          hadMultiTouch = true;
          gestureBlocked = true;
          event.preventDefault?.();
          event.stopPropagation?.();
        }
        return;
      }
      const touch = event.touches[0];
      if (selecting) {
        event.preventDefault(); event.stopPropagation();
        const point = position(touch); if (!point) return;
        selectionOverlay.update(anchor, point);
        return;
      }
      const totalDx = touch.clientX - origin.x;
      const totalDy = touch.clientY - origin.y;
      if (panning) {
        event.preventDefault(); event.stopPropagation();
        entry.panX = (entry.panX || 0) + (touch.clientX - lastTouch.x);
        lastTouch = { x: touch.clientX, y: touch.clientY };
        lastPoint = { x: touch.clientX, y: touch.clientY };
        this._syncMobileViewportTransform(entry);
        return;
      }
      if (swiping) {
        event.preventDefault(); event.stopPropagation();
        lastTouch = { x: touch.clientX, y: touch.clientY };
        lastPoint = { x: touch.clientX, y: touch.clientY };
        this._setMobileSwipePreview(entry, totalDx);
        return;
      }
      if (!scrolling) {
        if (Math.hypot(totalDx, totalDy) <= 8) return;
        moved = true;
        gestureBlocked = true;
        lastTap = null;
        clearHold();
        dismissStaleKeyboard();
        if (Math.abs(totalDx) > Math.abs(totalDy)) {
          const minPanX = this._mobileMinPanX(entry);
          const curPanX = entry.panX || 0;
          const canPanDir = minPanX < -1 && ((totalDx > 0 && curPanX < -1) || (totalDx < 0 && curPanX > minPanX + 1));
          if (canPanDir) {
            panning = true;
            entry.panX = curPanX + (touch.clientX - lastTouch.x);
            lastTouch = { x: touch.clientX, y: touch.clientY };
            lastPoint = { x: touch.clientX, y: touch.clientY };
            event.preventDefault(); event.stopPropagation();
            this._syncMobileViewportTransform(entry);
            return;
          }
          if (this.panes.size > 1 && Math.abs(totalDx) > Math.abs(totalDy) * 1.25) {
            swiping = true;
            lastTouch = { x: touch.clientX, y: touch.clientY };
            lastPoint = { x: touch.clientX, y: touch.clientY };
            this._setMobileSwipePreview(entry, totalDx);
            event.preventDefault(); event.stopPropagation();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        scrolling = true;
      }
      event.preventDefault();
      event.stopPropagation();
      const now = Date.now();
      const dy = lastTouch.y - touch.clientY;
      const dt = Math.max(1, now - lastMoveTime);
      lastTouch = { x: touch.clientX, y: touch.clientY };
      lastPoint = { x: touch.clientX, y: touch.clientY };
      lastMoveTime = now;
      velocity = smoothTouchVelocity(velocity, dy, dt);
      const cellH = Math.max(8, this._cellMetrics().height || 18);
      accumPx += dy;
      const lines = Math.trunc(accumPx / cellH);
      if (lines !== 0) {
        accumPx -= lines * cellH;
        applyScrollLines(lines, touch.clientX, touch.clientY);
      }
    };
    const onEnd = (event) => {
      clearHold(); origin = null; lastTouch = null;
      const remainingTouches = event.touches?.length || 0;
      const blocked = gestureBlocked || hadMultiTouch || Boolean(pinch) || panning || swiping || selecting || scrolling || moved;
      if (blocked) {
        suppressMouseUntil = Date.now() + 700;
        suppressClick = true;
      }
      if (pinch && remainingTouches < 2) {
        const activePinch = pinch;
        pinch = null;
        event.preventDefault?.(); event.stopPropagation?.();
        if (activePinch.mode === 'reflow') {
          const finalScale = entry.userScale || 1;
          entry._pinchReflowActive = false;
          entry.userScale = 1;
          entry.panX = 0;
          entry.panY = 0;
          this._syncMobileViewportTransform(entry);
          if (Math.abs(finalScale - 1) >= MOBILE_PINCH_COMMIT_THRESHOLD) {
            const nextSize = resolvePinchTargetFontSize(this.fontSize, finalScale);
            if (nextSize !== this.fontSize) {
              this.setFontSize(nextSize);
            }
          }
        } else {
          entry._pinchReflowActive = false;
          if ((entry.userScale || 1) <= 1.02) {
            entry.userScale = 1;
            entry.panX = 0;
            entry.panY = 0;
            this._syncMobileViewportTransform(entry);
          }
        }
      } else if (panning) {
        panning = false;
        event.preventDefault?.(); event.stopPropagation?.();
      } else if (swiping) {
        swiping = false;
        const start = swipeStart;
        swipeStart = null;
        event.preventDefault?.(); event.stopPropagation?.();
        const dir = (!hadMultiTouch && start)
          ? resolveHorizontalPaneSwipe(lastPoint.x - start.x, lastPoint.y - start.y, Date.now() - start.time)
          : 0;
        if (dir !== 0) {
          clearSwipePreview();
          this._stepMobilePane(dir);
        } else {
          clearSwipePreview({ springBack: true });
        }
      } else if (selecting) {
        event.preventDefault?.(); event.stopPropagation?.();
        selecting = false;
      } else if (scrolling) {
        event.preventDefault?.(); event.stopPropagation?.();
        scrolling = false;
        stopMomentum = startMomentumScroll({
          globalObj: this.global,
          initialVelocity: velocity,
          lastMoveTime,
          cellHeight: Math.max(8, this._cellMetrics().height || 18),
          onScrollLines: (lines) => applyScrollLines(lines, lastPoint.x, lastPoint.y),
          isDisposed: () => this.disposed,
        });
      } else if (blocked) {
        event.preventDefault?.(); event.stopPropagation?.();
      } else if (this._isMobile() && event.type === 'touchend') {
        const tapCell = position({ clientX: lastPoint.x, clientY: lastPoint.y });
        const inputAllowed = this._isPaneInputAllowed(entry.paneId);
        const { resolvedKind } = this._resolvePaneAgentVisual(entry);
        const zone = (inputAllowed && tapCell)
          ? detectMobileInputZone(term, { agentKind: resolvedKind })
          : null;
        const inInputZone = Boolean(zone && tapCell.row >= zone.topAbsRow && tapCell.row <= zone.bottomAbsRow);
        const cursorAbsRow = (term.buffer?.active?.baseY || 0) + (term.buffer?.active?.cursorY || 0);
        const isStrictPromptRow = Boolean(inInputZone && (zone.kind !== 'cursor' || tapCell.row === cursorAbsRow));

        suppressClick = true;
        suppressMouseUntil = Date.now() + 700;
        event.preventDefault?.(); event.stopPropagation?.();

        if (!isStrictPromptRow && this._tryActivateMobileLink(entry, tapCell)) {
          this._dismissMobileKeyboard(entry);
          if (remainingTouches === 0) {
            hadMultiTouch = false;
            gestureBlocked = false;
            moved = false;
          }
          return;
        }

        if (inInputZone) {
          this._openMobileKeyboard(entry);
        } else {
          this._dismissMobileKeyboard(entry);
        }
        if (inputAllowed && tapCell) {
          const screen = term.element?.querySelector?.('.xterm-screen') || term.element;
          const screenRect = screen?.getBoundingClientRect?.();
          const tapSeq = encodeMobileTouchTapInput({
            term,
            trackedModes: entry.mobileModes,
            cell: { col: tapCell.col, row: Math.max(0, tapCell.row - (term.buffer?.active?.viewportY || 0)) },
            pixelX: screenRect ? Math.max(0, lastPoint.x - screenRect.left) : 0,
            pixelY: screenRect ? Math.max(0, lastPoint.y - screenRect.top) : 0,
          });
          if (tapSeq) this._sendInput(entry.paneId, tapSeq, false);
        }
      }
      if (remainingTouches === 0) {
        hadMultiTouch = false;
        gestureBlocked = false;
        moved = false;
      }
    };
    const onCancel = () => {
      clearHold();
      stopMomentum();
      const wasReflow = pinch?.mode === 'reflow' || entry._pinchReflowActive;
      origin = null;
      lastTouch = null;
      pinch = null;
      panning = false;
      swiping = false;
      swipeStart = null;
      clearSwipePreview();
      scrolling = false;
      selecting = false;
      moved = false;
      lastTap = null;
      hadMultiTouch = false;
      gestureBlocked = false;
      suppressMouseUntil = Date.now() + 700;
      suppressClick = true;
      if (wasReflow) {
        entry._pinchReflowActive = false;
        entry.userScale = 1;
        entry.panX = 0;
        entry.panY = 0;
        this._syncMobileViewportTransform(entry);
      }
    };
    const onGesture = (event) => {
      if (!this._isMobile() || event.target?.closest?.('.wb-sel-overlay, .wb-touch-copy, .wb-scroll-bottom, .wb-history-pill, .seam-pane-takeover')) return;
      event.preventDefault?.();
    };
    const onMouseDown = (event) => {
      if (!this._isMobile() || event.target.closest?.('.wb-sel-overlay, .wb-touch-copy, .wb-scroll-bottom, .wb-history-pill, .seam-pane-takeover')) return;
      // Mobile focus is explicitly controlled by input-zone taps in touchend and the bottom "输入" button;
      // never let synthetic mousedown trigger xterm.js's unconditional term.focus().
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onClick = (event) => {
      if (event.target.closest?.('.wb-sel-overlay, .wb-touch-copy, .wb-scroll-bottom, .wb-history-pill, .seam-pane-takeover')) return;
      if (suppressClick || (this._isMobile() && Date.now() < suppressMouseUntil)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressClick = false;
      }
    };
    body.addEventListener('touchstart', onStart, { capture: true, passive: false });
    body.addEventListener('touchmove', onMove, { capture: true, passive: false });
    body.addEventListener('touchend', onEnd, { capture: true, passive: false });
    body.addEventListener('touchcancel', onCancel, { capture: true, passive: true });
    body.addEventListener('gesturestart', onGesture, { capture: true, passive: false });
    body.addEventListener('gesturechange', onGesture, { capture: true, passive: false });
    body.addEventListener('mousedown', onMouseDown, true);
    body.addEventListener('click', onClick, true);
    entry.cleanups.push(() => {
      clearHold(); stopMomentum(); selectionOverlay.dispose(); scrollBottomBtn.remove();
      onScrollSub?.dispose?.(); onParsedSub?.dispose?.();
      body.removeEventListener('touchstart', onStart, { capture: true });
      body.removeEventListener('touchmove', onMove, { capture: true });
      body.removeEventListener('touchend', onEnd, { capture: true });
      body.removeEventListener('touchcancel', onCancel, { capture: true });
      body.removeEventListener('gesturestart', onGesture, { capture: true });
      body.removeEventListener('gesturechange', onGesture, { capture: true });
      body.removeEventListener('mousedown', onMouseDown, true);
      body.removeEventListener('click', onClick, true);
    });
  }

  _disposePane(paneId) {
    const entry = this.panes.get(paneId);
    if (!entry) return;
    this.panes.delete(paneId);
    this._paneLastFocusedAt.delete(paneId);
    this.workplaneState.positions.delete(paneId);
    if (this.activePaneId === paneId) this.activePaneId = this.panes.keys().next().value || null;
    if (this._localActivePaneId === paneId) this._localActivePaneId = null;
    if (this._pendingSelectPane === paneId) this._pendingSelectPane = null;
    if (this.nativeFocusRequest === paneId) this.nativeFocusRequest = null;
    if (this.nativeKeyboardPane === paneId) this.nativeKeyboardPane = null;
    this.global.clearTimeout(entry._locateTimer);
    entry._locateTimer = null;
    const locateFlashTimer = this._locateFlashTimers.get(paneId);
    if (locateFlashTimer != null) {
      this.global.clearTimeout(locateFlashTimer);
      this._locateFlashTimers.delete(paneId);
    }
    entry.el?.classList?.remove('is-locate-flash');
    if (entry.el) this.nativeResizeObserver?.unobserve?.(entry.el);
    if (entry.nativePlaceholder) this.nativeResizeObserver?.unobserve?.(entry.nativePlaceholder);
    entry.gitSlotObserver?.disconnect?.();
    entry.gitSlotObserver = null;
    this._teardownPaneRenderer(entry);
    entry.el.remove();
    this._scheduleNativeGeometry();
  }

  _disconnect() {
    this.epoch++;
    this._stageLayoutOverrideActive = false;
    this.lastRequestedStageSize = null;
    this._savedTileEnv = null;
    this._pendingStageSwitch = null;
    this._lastEvacuateSig = null;
    this._lastStageSplitSizeSig = null;
    this._lastBackingSizeByPane.clear();
    this._cancelBackingResizeTimers();
    this._cancelStageSplitSizeTimer();
    for (const key of ['connectTimer', 'resizeTimer', '_stageLayoutTimer', '_viewportDemandTimer', 'retryTimer', '_ackTimer', '_dragCommitGuardTimer']) {
      this.global.clearTimeout(this[key]);
      this[key] = null;
    }
    this._pendingAcks.clear();
    this._lastFocusSig = null;
    this._lastViewportDemandSig = null;
    for (const pane of this.panes.values()) {
      pane.snapshotAssembly = null;
      pane.historyLoading = false;
      this._clearDeferredFlipSnapshot(pane);
    }
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
      try { this.ws.close(); } catch { /* closed */ }
      this.ws = null;
    }
  }

  _drop(retryable, message) {
    this._disconnect();
    if (!retryable) { this._setStatus('invalid', message); return; }
    this._setStatus('disconnected', message);
    if (++this.attempt <= 10 && this.visible) {
      this.retryTimer = this.global.setTimeout(() => {
        this.retryTimer = null;
        this._connect();
      }, Math.min(1000 * 1.5 ** (this.attempt - 1), 15_000));
    }
  }

  _pause(reason) {
    this._disconnect();
    for (const pane of this.panes.values()) {
      pane.term?.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25l');
    }
    const detached = !reason || ['detached', 'taken_over', 'tmux_client_exit'].includes(reason);
    this._setStatus(
      detached ? 'detached' : 'exited',
      reason === 'detached' || reason === 'taken_over'
        ? '会话已被其他端接管，画面已暂停更新，终端任务继续运行。'
        : detached
          ? '终端连接已结束，画面已暂停更新，可手动重新连接。'
          : reason === 'window_closed'
            ? '窗口已关闭'
            : '会话已结束，已保留最后画面。',
      reason || null,
    );
  }

  refresh() {
    if (this.disposed || this.status === 'exited' || this.status === 'invalid') return;
    this._disconnect();
    this.attempt = 0;
    this._setStatus('connecting', '正在重新连接');
    this.fit();
    this._connect();
  }

  invalidate(message = '远端窗口已不存在') {
    this._disconnect();
    this._setStatus('invalid', message);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._cancelWebglAttach();
    this._cancelStableFit();
    this._cancelFlipDeferredSafetyFlush();
    this._cancelWingSettleTimer();
    this._clearWingPointerGuard({ flush: false });
    this._clearPaneDragContext({ onlyOwnWindow: true });
    this._activeDragCleanup?.(false);
    cancelWorkplaneDrag(this.treeHost);
    this._clearJunctions();
    this._disconnect();
    this.global.clearTimeout(this.wheelTimer);
    if (this._deferredCardRefreshTimer != null) {
      this.global.clearTimeout(this._deferredCardRefreshTimer);
      this._deferredCardRefreshTimer = null;
    }
    for (const [paneId, timer] of this._locateFlashTimers.entries()) {
      this.global.clearTimeout(timer);
      this.panes.get(paneId)?.el?.classList?.remove('is-locate-flash');
    }
    this._locateFlashTimers.clear();
    if (this._windowSlideAnim && typeof this._windowSlideAnim.cancel === 'function') {
      this._windowSlideAnim.cancel();
      this._windowSlideAnim = null;
    }
    this._clearNativeFlipRestBoxes({ cancelAnimations: false });
    flushStageGhosts(this.treeHost);
    this.resizeObserver?.disconnect();
    this.nativeGeometryObserver?.disconnect();
    this.nativeResizeObserver?.disconnect();
    if (this.nativeGeometryTimer != null) {
      if (typeof this.global.cancelAnimationFrame === 'function') this.global.cancelAnimationFrame(this.nativeGeometryTimer);
      else this.global.clearTimeout(this.nativeGeometryTimer);
    }
    for (const cleanup of this.cleanups) {
      if (typeof cleanup === 'function') cleanup();
      else cleanup?.dispose?.();
    }
    this.cleanups = [];
    for (const paneId of [...this.panes.keys()]) this._disposePane(paneId);
    this.stage.remove();
    this._emitPanesChanged();
  }
}
