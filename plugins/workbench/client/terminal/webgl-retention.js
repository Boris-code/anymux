// Hidden WebGL context LRU retention with bounded grace-period full disposal.
// Retains at most MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS contexts briefly across rapid A↔B
// switches, then disposes the WebGL addon + calls WEBGL_lose_context so GPU IOSurfaces
// are fully released instead of leaking 0x0 zombie canvases.

export const MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS = 2;
export const HIDDEN_WEBGL_DISPOSE_DELAY_MS = 6_000;
// Exported alias kept for backward compatibility with callers/tests.
export const HIDDEN_WEBGL_CANVAS_RELEASE_DELAY_MS = HIDDEN_WEBGL_DISPOSE_DELAY_MS;

const releasedBackingState = new WeakMap();

/** Legacy no-op-safe helper kept for compatibility; prefer full WebGL disposal via registry grace timer. */
export function releaseWebglCanvasBackingWhileHidden(canvas) {
  if (!canvas || releasedBackingState.has(canvas)) return false;
  const width = Number(canvas.width) || 0;
  const height = Number(canvas.height) || 0;
  releasedBackingState.set(canvas, { width, height });
  if (width > 0) canvas.width = 0;
  if (height > 0) canvas.height = 0;
  return true;
}

/** Clear hidden-release tracking for a canvas and return its saved backing pixel dimensions if any. */
export function stopReleasingWebglCanvasBacking(canvas) {
  if (!canvas) return null;
  const saved = releasedBackingState.get(canvas) || null;
  if (saved) releasedBackingState.delete(canvas);
  return saved;
}

export function isWebglCanvasBackingReleased(canvas) {
  return Boolean(canvas && releasedBackingState.has(canvas));
}

/**
 * Create an LRU registry retaining hidden WebGL contexts for a brief grace window
 * before triggering full disposal (addon.dispose + WEBGL_lose_context).
 */
export function createHiddenWebglRetentionRegistry(options = {}) {
  const maxRetained = Number.isFinite(options.maxRetained) && options.maxRetained >= 0
    ? Math.floor(options.maxRetained)
    : MAX_RETAINED_HIDDEN_WEBGL_CONTEXTS;
  const rawDelay = options.disposeDelayMs !== undefined ? options.disposeDelayMs : options.releaseDelayMs;
  const disposeDelayMs = Number.isFinite(rawDelay) && rawDelay >= 0
    ? rawDelay
    : HIDDEN_WEBGL_DISPOSE_DELAY_MS;
  const setTimer = options.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options.clearTimeout || ((id) => globalThis.clearTimeout(id));
  const entries = new Map();

  const evictEntry = (key, record) => {
    entries.delete(key);
    if (record.releaseTimer != null) {
      clearTimer(record.releaseTimer);
      record.releaseTimer = null;
    }
    if (record.canvas) stopReleasingWebglCanvasBacking(record.canvas);
    record.dispose?.();
    record.onDispose?.(key);
  };

  return {
    get size() {
      return entries.size;
    },
    has(key) {
      return entries.has(key);
    },
    retain(key, descriptor = {}) {
      if (maxRetained === 0 || disposeDelayMs === 0) {
        descriptor.dispose?.();
        descriptor.onDispose?.(key);
        return false;
      }
      const existing = entries.get(key);
      if (existing) {
        if (existing.releaseTimer != null) clearTimer(existing.releaseTimer);
        entries.delete(key);
      }
      const canvas = descriptor.canvas || null;
      const record = {
        canvas,
        dispose: descriptor.dispose || null,
        onDispose: descriptor.onDispose || null,
        onReleaseCanvas: descriptor.onReleaseCanvas || null,
        releaseTimer: null,
      };
      if (disposeDelayMs > 0) {
        record.releaseTimer = setTimer(() => {
          record.releaseTimer = null;
          const current = entries.get(key);
          if (current !== record) return;
          evictEntry(key, record);
          if (canvas) record.onReleaseCanvas?.(canvas);
        }, disposeDelayMs);
      }
      entries.set(key, record);
      while (entries.size > maxRetained) {
        const oldestKey = entries.keys().next().value;
        const oldestRecord = entries.get(oldestKey);
        evictEntry(oldestKey, oldestRecord);
      }
      return true;
    },
    take(key) {
      const record = entries.get(key);
      if (!record) return null;
      entries.delete(key);
      if (record.releaseTimer != null) {
        clearTimer(record.releaseTimer);
        record.releaseTimer = null;
      }
      const savedBacking = record.canvas ? stopReleasingWebglCanvasBacking(record.canvas) : null;
      return {
        canvas: record.canvas,
        savedBacking,
      };
    },
    trim(maxEntries = maxRetained) {
      const limit = Number.isFinite(maxEntries) && maxEntries >= 0 ? Math.floor(maxEntries) : maxRetained;
      while (entries.size > limit) {
        const oldestKey = entries.keys().next().value;
        const oldestRecord = entries.get(oldestKey);
        evictEntry(oldestKey, oldestRecord);
      }
    },
    evict(key) {
      const record = entries.get(key);
      if (!record) return false;
      evictEntry(key, record);
      return true;
    },
    clear() {
      for (const [key, record] of [...entries.entries()]) {
        evictEntry(key, record);
      }
    },
  };
}

let defaultRegistry = null;

export function getHiddenWebglRetentionRegistry(options) {
  if (!defaultRegistry) {
    defaultRegistry = createHiddenWebglRetentionRegistry(options);
  }
  return defaultRegistry;
}
