// WebGL recovery & DPR repair, render-pause release, stable cell fit metrics,
// xterm <style> hoisting/pooling, theme contrast resolution, DOM block fills, and selection gutter stripping.

import { stopReleasingWebglCanvasBacking } from './webgl-retention.js';

export const WEBGL_CONTEXT_LOSS_RETRY_LIMIT = 3;
export const WEBGL_CONTEXT_LOSS_RETRY_WINDOW_MS = 60_000;
export const LIGHT_BG_MIN_CONTRAST = 4.5;
export const DARK_BG_MIN_CONTRAST = 3;

const BLOCK_FG_VAR = '--anymux-block-fg';
const FILL_ATTR = 'data-anymux-block-fill';
const INLINE_FG_ATTR = 'data-anymux-block-inline-fg';
const INLINE_DECORATION_FG_ATTR = 'data-anymux-block-inline-decoration-fg';

const MAX_XTERM_DOM_STYLE_SLOTS = 16;
const XTERM_OWNER_RE = /\.xterm-dom-renderer-owner-(\d+)\b/;
const XTERM_OWNER_TOKEN = '__ANYMUX_XTERM_OWNER__';
const XTERM_ID_TOKEN = '__ANYMUX_XTERM_ID__';
const xtermStylePools = new WeakMap();
const hoistedScreenElements = new WeakSet();

function getXtermStylePool(doc) {
  let pool = xtermStylePools.get(doc);
  if (!pool) {
    pool = {
      nextSlotId: 1,
      scrollbarEl: null,
      scrollbarText: '',
      slots: new Map(),
      elementSlotCounts: new WeakMap(),
    };
    xtermStylePools.set(doc, pool);
  }
  return pool;
}

function adjustElementSlotClass(pool, rootEl, slotClass, delta) {
  if (!rootEl?.classList || !slotClass) return;
  let counts = pool.elementSlotCounts.get(rootEl);
  if (!counts) {
    if (delta <= 0) return;
    counts = new Map();
    pool.elementSlotCounts.set(rootEl, counts);
  }
  const prev = counts.get(slotClass) || 0;
  const next = prev + delta;
  if (next <= 0) {
    counts.delete(slotClass);
    rootEl.classList.remove(slotClass);
    if (counts.size === 0) pool.elementSlotCounts.delete(rootEl);
  } else {
    counts.set(slotClass, next);
    if (prev === 0) rootEl.classList.add(slotClass);
  }
}

function materializeSlotCss(normalized, slot) {
  return normalized
    .replaceAll(XTERM_OWNER_TOKEN, slot.slotClass)
    .replaceAll(XTERM_ID_TOKEN, String(slot.id));
}

function acquireDomStyleSlot(doc, pool, normalized) {
  const existing = pool.slots.get(normalized);
  if (existing) {
    pool.slots.delete(normalized);
    pool.slots.set(normalized, existing);
    return existing;
  }
  if (pool.slots.size >= MAX_XTERM_DOM_STYLE_SLOTS) {
    for (const [key, candidate] of pool.slots.entries()) {
      if (candidate.refs.size === 0) {
        pool.slots.delete(key);
        const css = materializeSlotCss(normalized, candidate);
        if (candidate.styleEl.textContent !== css) {
          candidate.styleEl.textContent = css;
        }
        pool.slots.set(normalized, candidate);
        return candidate;
      }
    }
  }
  const id = pool.nextSlotId++;
  const slotClass = `seam-xterm-s${id}`;
  const styleEl = doc.createElement('style');
  styleEl.setAttribute('data-anymux-xterm-style', 'dom-slot');
  styleEl.setAttribute('data-slot', String(id));
  const slot = { id, slotClass, styleEl, refs: new Set() };
  styleEl.textContent = materializeSlotCss(normalized, slot);
  doc.head.appendChild(styleEl);
  pool.slots.set(normalized, slot);
  return slot;
}

function normalizeXtermDomCss(cssText, ownerId) {
  const ownerRe = new RegExp(`\\.xterm-dom-renderer-owner-${ownerId}\\b`, 'g');
  const blinkRe = new RegExp(`\\bblink_(underline|bar|block)_${ownerId}\\b`, 'g');
  return cssText
    .replace(ownerRe, `.${XTERM_OWNER_TOKEN}`)
    .replace(blinkRe, `seam_xterm_blink_$1_${XTERM_ID_TOKEN}`);
}

function bindPooledXtermStyle(doc, rootEl, styleNode) {
  const pool = getXtermStylePool(doc);
  const origRemove = typeof styleNode.remove === 'function' ? styleNode.remove.bind(styleNode) : null;
  let lastRaw = null;
  let currentSlot = null;
  let fallbackEl = null;
  const initialText = String(styleNode.textContent || '');
  if (styleNode.parentNode) {
    try { origRemove?.(); } catch { /* ignore */ }
  }
  if (initialText) {
    try { styleNode.textContent = ''; } catch { /* ignore */ }
  }

  const releaseSlot = () => {
    if (!currentSlot) return;
    currentSlot.refs.delete(styleNode);
    adjustElementSlotClass(pool, rootEl, currentSlot.slotClass, -1);
    currentSlot = null;
  };

  const releaseFallback = () => {
    if (!fallbackEl) return;
    const el = fallbackEl;
    fallbackEl = null;
    try { el.remove?.(); } catch { /* ignore */ }
  };

  const sync = (raw) => {
    const cssText = typeof raw === 'string' ? raw : String(raw ?? '');
    if (cssText === lastRaw) return;
    lastRaw = cssText;
    if (!cssText) {
      releaseSlot();
      releaseFallback();
      return;
    }
    const ownerMatch = XTERM_OWNER_RE.exec(cssText);
    if (!ownerMatch && cssText.includes('.xterm-scrollable-element > .scrollbar > .slider')) {
      releaseSlot();
      releaseFallback();
      if (!pool.scrollbarEl || !pool.scrollbarEl.isConnected) {
        pool.scrollbarEl = doc.createElement('style');
        pool.scrollbarEl.setAttribute('data-anymux-xterm-style', 'scrollbar');
        pool.scrollbarText = '';
        doc.head.appendChild(pool.scrollbarEl);
      }
      if (pool.scrollbarText !== cssText) {
        pool.scrollbarText = cssText;
        pool.scrollbarEl.textContent = cssText;
      }
      return;
    }
    if (ownerMatch) {
      releaseFallback();
      const normalized = normalizeXtermDomCss(cssText, ownerMatch[1]);
      const nextSlot = acquireDomStyleSlot(doc, pool, normalized);
      if (nextSlot !== currentSlot) {
        releaseSlot();
        currentSlot = nextSlot;
        nextSlot.refs.add(styleNode);
        adjustElementSlotClass(pool, rootEl, nextSlot.slotClass, 1);
      }
      return;
    }
    releaseSlot();
    if (!fallbackEl) {
      fallbackEl = doc.createElement('style');
      fallbackEl.setAttribute('data-anymux-xterm-style', 'fallback');
      doc.head.appendChild(fallbackEl);
    }
    if (fallbackEl.textContent !== cssText) {
      fallbackEl.textContent = cssText;
    }
  };

  Object.defineProperty(styleNode, 'textContent', {
    configurable: true,
    get() { return lastRaw ?? ''; },
    set(value) { sync(value); },
  });
  styleNode.remove = () => {
    lastRaw = null;
    releaseSlot();
    releaseFallback();
  };
  if (initialText) sync(initialText);
}

function installScreenStyleHoister(doc, screenEl, rootEl) {
  if (!doc?.head || !screenEl || !rootEl || hoistedScreenElements.has(screenEl)) return;
  hoistedScreenElements.add(screenEl);
  const origAppendChild = typeof screenEl.appendChild === 'function' ? screenEl.appendChild.bind(screenEl) : null;
  if (origAppendChild) {
    screenEl.appendChild = (child) => {
      if (String(child?.tagName || '').toUpperCase() === 'STYLE' && doc.head) {
        bindPooledXtermStyle(doc, rootEl, child);
        return child;
      }
      return origAppendChild(child);
    };
  }
  const existing = typeof screenEl.querySelectorAll === 'function' ? [...screenEl.querySelectorAll('style')] : [];
  for (const styleEl of existing) {
    bindPooledXtermStyle(doc, rootEl, styleEl);
  }
}

/**
 * Open an xterm.js instance while hoisting and deduplicating its injected <style> elements into document.head.
 * Keeping <style> nodes out of .xterm-screen avoids WebKit full-document Style::Scope rebuilds on pane moves,
 * cold terminal opens, repeated DomRenderer dimension updates, and WebGL addon handoffs.
 */
export function openTerminalWithHoistedStyles(term, container) {
  if (!term || typeof term.open !== 'function') return;
  const core = term._core;
  const doc = container?.ownerDocument || term.element?.ownerDocument || null;
  if (!core || !doc?.head) {
    term.open(container);
    return;
  }
  let installed = false;
  const install = (termEl) => {
    if (installed) return;
    const screenEl = core.screenElement || termEl?.querySelector?.('.xterm-screen');
    const rootEl = termEl || term.element || core.element;
    if (!screenEl || !rootEl) return;
    installed = true;
    installScreenStyleHoister(doc, screenEl, rootEl);
  };
  const sub = typeof core.onWillOpen === 'function'
    ? core.onWillOpen((el) => install(el))
    : null;
  try {
    term.open(container);
  } finally {
    try { sub?.dispose?.(); } catch { /* ignore */ }
  }
  install(term.element || core.element);
}

/** Resolve WCAG minimumContrastRatio by colorScheme: 4.5 on light backgrounds, 3 on dark backgrounds. */
export function resolveMinimumContrastRatio(colorScheme, override) {
  const num = Number(override);
  if (Number.isFinite(num) && num >= 1 && num <= 21) return num;
  return colorScheme === 'light' ? LIGHT_BG_MIN_CONTRAST : DARK_BG_MIN_CONTRAST;
}

/** Tracks bounded WebGL context-loss retries per pane (max 3 losses inside 60s). */
export function createWebglRecoveryPolicy(limit = WEBGL_CONTEXT_LOSS_RETRY_LIMIT, windowMs = WEBGL_CONTEXT_LOSS_RETRY_WINDOW_MS) {
  let losses = [];
  const prune = (now = Date.now()) => {
    const cutoff = now - windowMs;
    losses = losses.filter((ts) => ts > cutoff);
    return losses;
  };
  return {
    recordLoss(now = Date.now()) {
      prune(now).push(now);
      return losses.length;
    },
    canRetry(now = Date.now()) {
      return prune(now).length < limit;
    },
    reset() {
      losses = [];
    },
    count(now = Date.now()) {
      return prune(now).length;
    },
  };
}

// xterm 6 schedules parsed rows for the next animation frame. In WKWebView,
// submitting a small echo earlier can make the current compositor deadline.
export function flushPendingEcho(term) {
  const service = term?._core?._renderService;
  const pending = service?._renderDebouncer;
  const win = pending?._coreBrowserService?.window;
  if (service?._isPaused || service?._coreService?.decPrivateModes?.synchronizedOutput
    || pending?._animationFrame == null || pending._rowStart == null || pending._rowEnd == null
    || typeof pending._innerRefresh !== 'function' || typeof win?.cancelAnimationFrame !== 'function') return;
  const frame = pending._animationFrame;
  try {
    pending._innerRefresh();
    win.cancelAnimationFrame(frame);
  } catch {
    // Keep the regular frame available if the renderer changed during parsing.
    try { term.refresh(0, term.rows - 1); } catch { /* renderer disposed */ }
  }
}

/** Release xterm's paused render latch and synchronously flush viewport repaint on reveal/unpark. */
export function forceRepaintThroughRenderPause(term) {
  const service = term?._core?._renderService;
  if (!service || typeof service.refreshRows !== 'function' || service._isPaused !== true) {
    return false;
  }
  const rows = term.rows;
  if (typeof rows !== 'number' || rows < 1) return false;
  service._isPaused = false;
  service._needsFullRefresh = false;
  try { service._pausedResizeTask?.flush?.(); } catch { /* ignore */ }
  try {
    service.refreshRows(0, rows - 1, true);
    return true;
  } catch {
    return false;
  }
}

/** Repair WebGL canvas backing store size or renderer grid when DPR/cols/rows drifted while hidden or paused. */
export function repairPaneWebglCanvasDpr(term) {
  const renderer = term?._core?._renderService?._renderer?.value;
  if (!renderer) return 'current';
  const canvas = renderer._canvas ?? renderer._gl?.canvas ?? null;

  const model = renderer._model;
  const modelMismatch = (Number.isInteger(model?.cols) && model.cols !== term.cols)
    || (Number.isInteger(model?.rows) && model.rows !== term.rows);
  const cssCell = renderer.dimensions?.css?.cell;
  const cssCanvas = renderer.dimensions?.css?.canvas;
  const cssGridMismatch = Boolean(
    cssCell?.width > 0
    && cssCell?.height > 0
    && cssCanvas
    && term.cols > 0
    && term.rows > 0
    && (
      Math.abs(cssCanvas.width - term.cols * cssCell.width) > cssCell.width * 0.5
      || Math.abs(cssCanvas.height - term.rows * cssCell.height) > cssCell.height * 0.5
    ),
  );
  const screenEl = term?._core?.screenElement;
  const screenW = screenEl ? parseFloat(screenEl.style?.width) : NaN;
  const screenH = screenEl ? parseFloat(screenEl.style?.height) : NaN;
  const screenMismatch = Boolean(
    cssCanvas?.width > 0
    && cssCanvas?.height > 0
    && (
      (Number.isFinite(screenW) && Math.abs(screenW - cssCanvas.width) > 2)
      || (Number.isFinite(screenH) && Math.abs(screenH - cssCanvas.height) > 2)
    ),
  );
  const gridMismatch = modelMismatch || cssGridMismatch || screenMismatch;

  if (!canvas) {
    if (!term?.element?.isConnected) return 'deferred';
    if (!gridMismatch) return 'current';
    try {
      renderer.handleResize?.(term.cols, term.rows);
      term.refresh?.(0, Math.max(0, (term.rows || 1) - 1));
      return 'repaired';
    } catch {
      return 'deferred';
    }
  }

  if (!canvas.isConnected) return 'deferred';
  const view = canvas.ownerDocument?.defaultView;
  const expected = renderer.dimensions?.device?.canvas;
  const expectedW = expected?.width ?? 0;
  const expectedH = expected?.height ?? 0;
  if (!view || (!gridMismatch && (expectedW <= 0 || expectedH <= 0))) return 'deferred';

  const dprChanged = typeof renderer._devicePixelRatio === 'number' && renderer._devicePixelRatio !== view.devicePixelRatio;
  const tolerance = Math.max(1, Math.ceil((view.devicePixelRatio || 1) / 2));
  if (!dprChanged
    && !gridMismatch
    && expectedW > 0
    && expectedH > 0
    && Math.abs(canvas.width - expectedW) <= tolerance
    && Math.abs(canvas.height - expectedH) <= tolerance) {
    return 'current';
  }
  try {
    renderer.handleDevicePixelRatioChange?.();
    renderer.handleResize?.(term.cols, term.rows);
    term.refresh?.(0, Math.max(0, (term.rows || 1) - 1));
    return 'repaired';
  } catch {
    return 'deferred';
  }
}

/** Restore WebGL canvas backing dimensions synchronously after hidden backing release. */
export function restoreReleasedPaneWebglCanvas(term, devicePixelSize = null) {
  const renderer = term?._core?._renderService?._renderer?.value;
  const canvas = renderer?._canvas ?? renderer?._gl?.canvas;
  if (!canvas) return false;
  const saved = stopReleasingWebglCanvasBacking(canvas);
  const expected = renderer?.dimensions?.device?.canvas || term?._core?._renderService?.dimensions?.device?.canvas;
  const targetW = Math.round(Number(devicePixelSize?.width) || Number(expected?.width) || Number(saved?.width) || 0);
  const targetH = Math.round(Number(devicePixelSize?.height) || Number(expected?.height) || Number(saved?.height) || 0);
  const needsRestore = Boolean(saved) || canvas.width === 0 || canvas.height === 0;
  if (!needsRestore) return false;
  if (targetW > 0 && targetH > 0) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  try {
    renderer?.handleDevicePixelRatioChange?.();
    renderer?.handleResize?.(term.cols, term.rows);
    term.refresh?.(0, Math.max(0, (term.rows || 1) - 1));
  } catch { /* ignore */ }
  return true;
}

/** Read grid-independent cell dimensions from device pixel metrics divided by DPR. */
export function readStableCellSize(term, fallbackDpr = 1) {
  const dims = term?._core?._renderService?.dimensions;
  if (!dims) return null;
  const dpr = term.element?.ownerDocument?.defaultView?.devicePixelRatio || fallbackDpr || 1;
  const devW = dims.device?.cell?.width;
  const devH = dims.device?.cell?.height;
  if (devW > 0 && devH > 0 && dpr > 0) {
    const width = devW / dpr;
    const height = devH / dpr;
    if (width > 2 && height > 4) return { width, height };
  }
  const css = dims.css?.cell;
  if (css?.width > 2 && css?.height > 4) return { width: css.width, height: css.height };
  return null;
}

// --- DOM Block Element Fill (seamless U+2580..U+2595 without WebGL custom glyphs) ---

function gradient(axis, solidPercent, fromStart) {
  const dir = axis === 'bottom' ? 'to bottom' : 'to right';
  const fg = `var(${BLOCK_FG_VAR})`;
  if (fromStart) return `linear-gradient(${dir}, ${fg} ${solidPercent}%, transparent ${solidPercent}%)`;
  const gap = 100 - solidPercent;
  return `linear-gradient(${dir}, transparent ${gap}%, ${fg} ${gap}%)`;
}

export function backgroundImageForUniformBlockRun(text) {
  if (!text) return null;
  const ch = text[0];
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] !== ch) return null;
  }
  const code = ch.codePointAt(0) ?? 0;
  if (code === 0x2580) return gradient('bottom', 50, true);
  if (code >= 0x2581 && code <= 0x2588) return gradient('bottom', (code - 0x2580) * 12.5, false);
  if (code >= 0x2589 && code <= 0x258f) return gradient('right', (8 - (code - 0x2588)) * 12.5, true);
  if (code === 0x2590) return gradient('right', 50, false);
  if (code === 0x2594) return gradient('bottom', 12.5, true);
  if (code === 0x2595) return gradient('right', 12.5, false);
  return null;
}

function clearBlockFill(span) {
  if (!span.hasAttribute?.(FILL_ATTR)) return;
  const origColor = span.getAttribute(INLINE_FG_ATTR);
  const origDecColor = span.getAttribute(INLINE_DECORATION_FG_ATTR);
  const ownsColor = span.style.color === 'transparent';
  const ownsDec = origDecColor !== null && span.style.textDecorationColor === `var(${BLOCK_FG_VAR})`;
  span.removeAttribute(FILL_ATTR);
  span.removeAttribute(INLINE_FG_ATTR);
  span.removeAttribute(INLINE_DECORATION_FG_ATTR);
  span.style.removeProperty('background-image');
  span.style.removeProperty('background-size');
  span.style.removeProperty('background-repeat');
  span.style.removeProperty(BLOCK_FG_VAR);
  if (ownsDec) {
    if (origDecColor) span.style.textDecorationColor = origDecColor;
    else span.style.removeProperty('text-decoration-color');
  }
  if (ownsColor) {
    if (origColor) span.style.color = origColor;
    else span.style.removeProperty('color');
  }
}

function collectBlockRowOps(row, getStyle, toClear, toApply) {
  for (const span of row.querySelectorAll('span')) {
    const text = span.textContent ?? '';
    const fill = backgroundImageForUniformBlockRun(text);
    if (!fill) {
      if (span.hasAttribute?.(FILL_ATTR)) toClear.push(span);
      continue;
    }
    const inlineFg = span.style.color;
    const ownsColor = span.hasAttribute(FILL_ATTR) && inlineFg === 'transparent';
    if (ownsColor && span.getAttribute(FILL_ATTR) === text) continue;
    const fg = ownsColor
      ? span.style.getPropertyValue(BLOCK_FG_VAR)
      : (inlineFg || (getStyle ? getStyle(span).color : ''));
    if (!fg) continue;
    const inlineDec = span.style.textDecorationColor;
    toApply.push({ span, text, fill, inlineFg, ownsColor, fg, inlineDec });
  }
}

export function applyDomBlockFills(root, range) {
  if (!root || typeof root.querySelector !== 'function') return;
  const rows = root.querySelector('.xterm-rows');
  if (!rows) return;
  const start = Math.max(0, range?.start ?? 0);
  const end = Math.min(range?.end ?? rows.children.length - 1, rows.children.length - 1);
  if (start > end) return;
  const view = root.ownerDocument?.defaultView;
  const getStyle = typeof view?.getComputedStyle === 'function'
    ? (el) => view.getComputedStyle(el)
    : (typeof getComputedStyle === 'function' ? getComputedStyle : null);
  const toClear = [];
  const toApply = [];
  // Read phase: finish all getComputedStyle queries before mutating any inline styles.
  for (let row = start; row <= end; row += 1) {
    if (rows.children[row]) collectBlockRowOps(rows.children[row], getStyle, toClear, toApply);
  }
  // Write phase: apply clears and fills without interleaved forced style recalc.
  for (const span of toClear) clearBlockFill(span);
  for (const { span, text, fill, inlineFg, ownsColor, fg, inlineDec } of toApply) {
    if (!ownsColor) span.setAttribute(INLINE_FG_ATTR, inlineFg);
    if (!inlineDec || inlineDec === 'currentcolor' || inlineDec === 'initial' || inlineDec === 'unset') {
      span.setAttribute(INLINE_DECORATION_FG_ATTR, inlineDec);
      span.style.textDecorationColor = `var(${BLOCK_FG_VAR})`;
    }
    span.setAttribute(FILL_ATTR, text);
    span.style.setProperty(BLOCK_FG_VAR, fg);
    span.style.color = 'transparent';
    span.style.backgroundImage = fill;
    span.style.backgroundSize = `${100 / text.length}% 100%`;
    span.style.backgroundRepeat = 'repeat-x';
  }
}

/** Strip shared leading left-gutter whitespace from multi-line selections while keeping relative indentation and CRLF. */
export function stripTerminalSelectionGutter(selection) {
  if (typeof selection !== 'string' || !selection) return '';
  const lines = selection.split('\n').map((raw) => {
    const hasCr = raw.endsWith('\r');
    const text = hasCr ? raw.slice(0, -1) : raw;
    const indent = /^ */.exec(text)?.[0].length ?? 0;
    return { indent, text, terminator: hasCr ? '\r' : '' };
  });
  let gutter = Number.POSITIVE_INFINITY;
  for (const { indent, text } of lines) {
    if (indent === text.length) continue;
    gutter = Math.min(gutter, indent);
    if (gutter === 0) return selection;
  }
  if (!Number.isFinite(gutter) || gutter === 0) return selection;
  return lines
    .map(({ indent, text, terminator }) => text.slice(Math.min(indent, gutter)) + terminator)
    .join('\n');
}
