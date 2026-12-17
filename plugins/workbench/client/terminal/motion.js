// ESM bridge for shared spring presets, analytic linear() easing,
// motion phase controller, and 3-phase single-rAF frame scheduler.

export const SPRING_PRESETS = Object.freeze({
  snappy: Object.freeze({ mass: 1, stiffness: 420, damping: 36, durationMs: 200 }),
  stage: Object.freeze({ mass: 1, stiffness: 340, damping: 32, durationMs: 240 }),
  drawer: Object.freeze({ mass: 1, stiffness: 360, damping: 34, durationMs: 220 }),
});

export const FALLBACK_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';

const SAMPLE_COUNT = 24;
const springCache = new Map();
const fallbackRuntimes = new WeakMap();

function resolveSpringSpec(presetOrName, durationMs) {
  const base = typeof presetOrName === 'string'
    ? (SPRING_PRESETS[presetOrName] || SPRING_PRESETS.stage)
    : (presetOrName && typeof presetOrName === 'object' ? presetOrName : SPRING_PRESETS.stage);
  const m = Number(base.mass) > 0 ? Number(base.mass) : 1;
  const k = Number(base.stiffness) > 0 ? Number(base.stiffness) : SPRING_PRESETS.stage.stiffness;
  const c = Number(base.damping) >= 0 ? Number(base.damping) : SPRING_PRESETS.stage.damping;
  const effectiveDurationMs = (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0)
    ? durationMs
    : ((typeof base.durationMs === 'number' && Number.isFinite(base.durationMs) && base.durationMs > 0)
      ? base.durationMs
      : SPRING_PRESETS.stage.durationMs);
  return { m, k, c, durationMs: effectiveDurationMs };
}

function evaluateSpring(m, k, c, t) {
  if (t <= 0) return 0;
  const omega0 = Math.sqrt(k / m);
  const zeta = c / (2 * Math.sqrt(k * m));
  if (Math.abs(zeta - 1) < 1e-6) {
    return 1 - Math.exp(-omega0 * t) * (1 + omega0 * t);
  }
  if (zeta < 1) {
    const sqrtTerm = Math.sqrt(1 - zeta * zeta);
    const wd = omega0 * sqrtTerm;
    return 1 - Math.exp(-zeta * omega0 * t) * (Math.cos(wd * t) + (zeta / sqrtTerm) * Math.sin(wd * t));
  }
  const gamma = omega0 * Math.sqrt(zeta * zeta - 1);
  const r1 = -omega0 * zeta + gamma;
  const r2 = -omega0 * zeta - gamma;
  return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
}

/**
 * Compile an analytic CSS linear() easing curve for a damped harmonic oscillator,
 * or return FALLBACK_EASING when CSS linear() is unsupported.
 */
export function springEasing(presetOrName, durationMs, global = globalThis) {
  const g = global || globalThis;
  let supportsLinear = false;
  try {
    supportsLinear = g?.CSS?.supports?.('animation-timing-function', 'linear(0, 1)') === true;
  } catch {
    supportsLinear = false;
  }
  if (!supportsLinear) return FALLBACK_EASING;

  const spec = resolveSpringSpec(presetOrName, durationMs);
  const cacheKey = `${spec.m}:${spec.k}:${spec.c}:${spec.durationMs}`;
  if (springCache.has(cacheKey)) return springCache.get(cacheKey);

  const durationSec = spec.durationMs / 1000;
  const valueAtEnd = evaluateSpring(spec.m, spec.k, spec.c, durationSec);
  const norm = Math.abs(valueAtEnd) > 1e-6 ? valueAtEnd : 1;
  const points = [];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    if (i === 0) {
      points.push(0);
    } else if (i === SAMPLE_COUNT - 1) {
      points.push(1);
    } else {
      const t = (i / (SAMPLE_COUNT - 1)) * durationSec;
      const v = evaluateSpring(spec.m, spec.k, spec.c, t) / norm;
      points.push(Number(v.toFixed(4)));
    }
  }
  const result = 'linear(' + points.join(', ') + ')';
  springCache.set(cacheKey, result);
  return result;
}

function createFrameScheduler(g) {
  const measureQueue = new Map();
  const mutateQueue = new Map();
  const bridgeQueue = new Map();
  let scheduled = false;
  let scheduledViaRaf = false;
  let handle = null;
  let currentPhase = null;

  const hasPending = () => measureQueue.size > 0 || mutateQueue.size > 0 || bridgeQueue.size > 0;

  const cancelScheduled = () => {
    if (!scheduled) return;
    scheduled = false;
    const h = handle;
    handle = null;
    if (scheduledViaRaf) {
      if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(h);
    } else if (typeof g.clearTimeout === 'function') {
      g.clearTimeout(h);
    }
  };

  const drainMap = (queue) => {
    if (!queue.size) return;
    const callbacks = Array.from(queue.values());
    queue.clear();
    for (const fn of callbacks) {
      try {
        fn();
      } catch {
        // Isolate per-callback failures so remaining frame tasks still run.
      }
    }
  };

  const flushNow = () => {
    cancelScheduled();
    currentPhase = 'measure';
    drainMap(measureQueue);
    currentPhase = 'mutate';
    drainMap(mutateQueue);
    currentPhase = 'bridge';
    drainMap(bridgeQueue);
    currentPhase = null;
    if (hasPending()) schedule();
  };

  const runScheduledFlush = () => {
    scheduled = false;
    scheduledViaRaf = false;
    handle = null;
    flushNow();
  };

  const schedule = () => {
    if (scheduled || !hasPending()) return;
    const hidden = g?.document?.hidden === true;
    const useRaf = !hidden && typeof g?.requestAnimationFrame === 'function';
    scheduled = true;
    scheduledViaRaf = useRaf;
    if (useRaf) {
      handle = g.requestAnimationFrame(runScheduledFlush);
    } else {
      const setTimer = typeof g?.setTimeout === 'function' ? g.setTimeout.bind(g) : setTimeout;
      handle = setTimer(runScheduledFlush, 16);
      if (handle && typeof handle.unref === 'function') handle.unref();
    }
  };

  const enqueue = (phase, queue, key, fn) => {
    if (typeof fn !== 'function') return;
    queue.set(key, fn);
    if (currentPhase === null) {
      schedule();
      return;
    }
    const order = { measure: 0, mutate: 1, bridge: 2 };
    if (order[phase] <= order[currentPhase]) schedule();
  };

  return {
    measure: (key, fn) => enqueue('measure', measureQueue, key, fn),
    mutate: (key, fn) => enqueue('mutate', mutateQueue, key, fn),
    bridge: (key, fn) => enqueue('bridge', bridgeQueue, key, fn),
    cancel: (key) => {
      measureQueue.delete(key);
      mutateQueue.delete(key);
      bridgeQueue.delete(key);
      if (!hasPending()) cancelScheduled();
    },
    flushNow,
  };
}

function createMotionPhaseController(g, scheduler) {
  const activeTokens = new Map();
  const settleCallbacks = new Map();
  let currentState = 'IDLE';
  let seq = 0;

  const recomputeState = () => {
    if (!activeTokens.size) {
      currentState = 'IDLE';
      return;
    }
    let next = 'TRANSITION_ACTIVE';
    for (const entry of activeTokens.values()) {
      if (entry.kind === 'gesture') {
        next = 'GESTURE_ACTIVE';
        break;
      }
    }
    currentState = next;
  };

  const drainSettle = () => {
    if (!settleCallbacks.size) return;
    const callbacks = Array.from(settleCallbacks.values());
    settleCallbacks.clear();
    for (const fn of callbacks) {
      try {
        fn();
      } catch {
        // Keep draining remaining settle callbacks if one throws.
      }
    }
  };

  const endMotion = (token) => {
    if (!activeTokens.has(token)) return false;
    const entry = activeTokens.get(token);
    activeTokens.delete(token);
    if (entry.timerId != null) {
      const clearTimer = typeof g?.clearTimeout === 'function' ? g.clearTimeout.bind(g) : clearTimeout;
      clearTimer(entry.timerId);
    }
    const prevState = currentState;
    recomputeState();
    if (prevState !== 'IDLE' && currentState === 'IDLE') {
      drainSettle();
    }
    return true;
  };

  return {
    get state() {
      return currentState;
    },
    beginMotion(kind, { source = '', durationMs } = {}) {
      const normKind = kind === 'gesture' ? 'gesture' : 'transition';
      const token = `motion:${++seq}`;
      let timerId = null;
      if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
        const setTimer = typeof g?.setTimeout === 'function' ? g.setTimeout.bind(g) : setTimeout;
        timerId = setTimer(() => endMotion(token), durationMs + 120);
        if (timerId && typeof timerId.unref === 'function') timerId.unref();
      }
      activeTokens.set(token, { kind: normKind, source, timerId });
      recomputeState();
      return token;
    },
    endMotion,
    isAnimating: () => currentState !== 'IDLE',
    isGesturing: () => currentState === 'GESTURE_ACTIVE',
    onSettle(key, fn, opts) {
      if (typeof fn !== 'function') return;
      if (currentState !== 'IDLE') {
        settleCallbacks.set(key, fn);
        return;
      }
      if (opts?.immediateIfIdle === true) {
        try {
          fn();
        } catch {
          // Isolate callback errors.
        }
        return;
      }
      scheduler.mutate('settle:' + String(key), fn);
    },
    cancelSettle(key) {
      settleCallbacks.delete(key);
      scheduler.cancel('settle:' + String(key));
    },
  };
}

/**
 * Return window.AnymuxMotion if loaded, or a WeakMap-cached standalone runtime for `global`.
 */
export function getMotionRuntime(global = globalThis) {
  const g = global || globalThis;
  if (g?.AnymuxMotion) return g.AnymuxMotion;
  if (fallbackRuntimes.has(g)) return fallbackRuntimes.get(g);
  const scheduler = createFrameScheduler(g);
  const phase = createMotionPhaseController(g, scheduler);
  const runtime = {
    SPRING_PRESETS,
    FALLBACK_EASING,
    springEasing: (presetOrName, durationMs, targetGlobal) => springEasing(presetOrName, durationMs, targetGlobal || g),
    phase,
    scheduler,
  };
  fallbackRuntimes.set(g, runtime);
  return runtime;
}
