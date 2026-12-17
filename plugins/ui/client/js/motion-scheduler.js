// Global motion phase controller, 3-phase single-rAF frame scheduler,
// analytic linear() spring compiler, and overlay registry.

(function (global) {
  'use strict';

  var SPRING_PRESETS = Object.freeze({
    snappy: Object.freeze({ mass: 1, stiffness: 420, damping: 36, durationMs: 200 }),
    stage: Object.freeze({ mass: 1, stiffness: 340, damping: 32, durationMs: 240 }),
    drawer: Object.freeze({ mass: 1, stiffness: 360, damping: 34, durationMs: 220 }),
  });

  var FALLBACK_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
  var SAMPLE_COUNT = 24;
  var springCache = new Map();

  function resolveSpringSpec(presetOrName, durationMs) {
    var base = typeof presetOrName === 'string'
      ? (SPRING_PRESETS[presetOrName] || SPRING_PRESETS.stage)
      : (presetOrName && typeof presetOrName === 'object' ? presetOrName : SPRING_PRESETS.stage);
    var m = Number(base.mass) > 0 ? Number(base.mass) : 1;
    var k = Number(base.stiffness) > 0 ? Number(base.stiffness) : SPRING_PRESETS.stage.stiffness;
    var c = Number(base.damping) >= 0 ? Number(base.damping) : SPRING_PRESETS.stage.damping;
    var effDur = (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0)
      ? durationMs
      : ((typeof base.durationMs === 'number' && Number.isFinite(base.durationMs) && base.durationMs > 0)
        ? base.durationMs
        : SPRING_PRESETS.stage.durationMs);
    return { m: m, k: k, c: c, durationMs: effDur };
  }

  function evaluateSpring(m, k, c, t) {
    if (t <= 0) return 0;
    var omega0 = Math.sqrt(k / m);
    var zeta = c / (2 * Math.sqrt(k * m));
    if (Math.abs(zeta - 1) < 1e-6) {
      return 1 - Math.exp(-omega0 * t) * (1 + omega0 * t);
    }
    if (zeta < 1) {
      var sqrtTerm = Math.sqrt(1 - zeta * zeta);
      var wd = omega0 * sqrtTerm;
      return 1 - Math.exp(-zeta * omega0 * t) * (Math.cos(wd * t) + (zeta / sqrtTerm) * Math.sin(wd * t));
    }
    var gamma = omega0 * Math.sqrt(zeta * zeta - 1);
    var r1 = -omega0 * zeta + gamma;
    var r2 = -omega0 * zeta - gamma;
    return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
  }

  function springEasing(presetOrName, durationMs, targetGlobal) {
    var g = targetGlobal || global;
    var supportsLinear = false;
    try {
      supportsLinear = !!(g && g.CSS && typeof g.CSS.supports === 'function'
        && g.CSS.supports('animation-timing-function', 'linear(0, 1)') === true);
    } catch (_) {
      supportsLinear = false;
    }
    if (!supportsLinear) return FALLBACK_EASING;

    var spec = resolveSpringSpec(presetOrName, durationMs);
    var cacheKey = spec.m + ':' + spec.k + ':' + spec.c + ':' + spec.durationMs;
    if (springCache.has(cacheKey)) return springCache.get(cacheKey);

    var durationSec = spec.durationMs / 1000;
    var valueAtEnd = evaluateSpring(spec.m, spec.k, spec.c, durationSec);
    var norm = Math.abs(valueAtEnd) > 1e-6 ? valueAtEnd : 1;
    var points = [];
    for (var i = 0; i < SAMPLE_COUNT; i++) {
      if (i === 0) {
        points.push(0);
      } else if (i === SAMPLE_COUNT - 1) {
        points.push(1);
      } else {
        var t = (i / (SAMPLE_COUNT - 1)) * durationSec;
        var v = evaluateSpring(spec.m, spec.k, spec.c, t) / norm;
        points.push(Number(v.toFixed(4)));
      }
    }
    var result = 'linear(' + points.join(', ') + ')';
    springCache.set(cacheKey, result);
    return result;
  }

  function createFrameScheduler(g) {
    var measureQueue = new Map();
    var mutateQueue = new Map();
    var bridgeQueue = new Map();
    var scheduled = false;
    var scheduledViaRaf = false;
    var handle = null;
    var currentPhase = null;

    function hasPending() {
      return measureQueue.size > 0 || mutateQueue.size > 0 || bridgeQueue.size > 0;
    }

    function cancelScheduled() {
      if (!scheduled) return;
      scheduled = false;
      var h = handle;
      handle = null;
      if (scheduledViaRaf) {
        if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(h);
      } else if (typeof g.clearTimeout === 'function') {
        g.clearTimeout(h);
      }
    }

    function drainMap(queue) {
      if (!queue.size) return;
      var callbacks = Array.from(queue.values());
      queue.clear();
      for (var i = 0; i < callbacks.length; i++) {
        try {
          callbacks[i]();
        } catch (_) {
          // Isolate per-callback failures so remaining frame tasks still run.
        }
      }
    }

    function flushNow() {
      cancelScheduled();
      currentPhase = 'measure';
      drainMap(measureQueue);
      currentPhase = 'mutate';
      drainMap(mutateQueue);
      currentPhase = 'bridge';
      drainMap(bridgeQueue);
      currentPhase = null;
      if (hasPending()) schedule();
    }

    function runScheduledFlush() {
      scheduled = false;
      scheduledViaRaf = false;
      handle = null;
      flushNow();
    }

    function schedule() {
      if (scheduled || !hasPending()) return;
      var hidden = !!(g && g.document && g.document.hidden === true);
      var useRaf = !hidden && typeof g.requestAnimationFrame === 'function';
      scheduled = true;
      scheduledViaRaf = useRaf;
      if (useRaf) {
        handle = g.requestAnimationFrame(runScheduledFlush);
      } else {
        handle = g.setTimeout(runScheduledFlush, 16);
        if (handle && typeof handle.unref === 'function') handle.unref();
      }
    }

    function enqueue(phase, queue, key, fn) {
      if (typeof fn !== 'function') return;
      queue.set(key, fn);
      if (currentPhase === null) {
        schedule();
        return;
      }
      var order = { measure: 0, mutate: 1, bridge: 2 };
      if (order[phase] <= order[currentPhase]) {
        schedule();
      }
    }

    return {
      measure: function (key, fn) { enqueue('measure', measureQueue, key, fn); },
      mutate: function (key, fn) { enqueue('mutate', mutateQueue, key, fn); },
      bridge: function (key, fn) { enqueue('bridge', bridgeQueue, key, fn); },
      cancel: function (key) {
        measureQueue.delete(key);
        mutateQueue.delete(key);
        bridgeQueue.delete(key);
        if (!hasPending()) cancelScheduled();
      },
      flushNow: flushNow,
    };
  }

  function createMotionPhaseController(g, scheduler) {
    var activeTokens = new Map();
    var settleCallbacks = new Map();
    var currentState = 'IDLE';
    var seq = 0;

    function recomputeState() {
      if (!activeTokens.size) {
        currentState = 'IDLE';
        return;
      }
      var next = 'TRANSITION_ACTIVE';
      activeTokens.forEach(function (entry) {
        if (entry.kind === 'gesture') next = 'GESTURE_ACTIVE';
      });
      currentState = next;
    }

    function drainSettle() {
      if (!settleCallbacks.size) return;
      var callbacks = Array.from(settleCallbacks.values());
      settleCallbacks.clear();
      for (var i = 0; i < callbacks.length; i++) {
        try {
          callbacks[i]();
        } catch (_) {
          // Keep draining remaining settle callbacks if one throws.
        }
      }
    }

    function endMotion(token) {
      if (!activeTokens.has(token)) return false;
      var entry = activeTokens.get(token);
      activeTokens.delete(token);
      if (entry.timerId != null && typeof g.clearTimeout === 'function') {
        g.clearTimeout(entry.timerId);
      }
      var prevState = currentState;
      recomputeState();
      if (prevState !== 'IDLE' && currentState === 'IDLE') {
        drainSettle();
      }
      return true;
    }

    return {
      get state() {
        return currentState;
      },
      beginMotion: function (kind, opts) {
        var o = opts || {};
        var normKind = kind === 'gesture' ? 'gesture' : 'transition';
        var token = 'motion:' + (++seq);
        var timerId = null;
        var durationMs = o.durationMs;
        if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 && typeof g.setTimeout === 'function') {
          timerId = g.setTimeout(function () {
            endMotion(token);
          }, durationMs + 120);
          if (timerId && typeof timerId.unref === 'function') timerId.unref();
        }
        activeTokens.set(token, {
          kind: normKind,
          source: o.source || '',
          timerId: timerId,
        });
        recomputeState();
        return token;
      },
      endMotion: endMotion,
      isAnimating: function () {
        return currentState !== 'IDLE';
      },
      isGesturing: function () {
        return currentState === 'GESTURE_ACTIVE';
      },
      onSettle: function (key, fn, opts) {
        if (typeof fn !== 'function') return;
        if (currentState !== 'IDLE') {
          settleCallbacks.set(key, fn);
          return;
        }
        if (opts && opts.immediateIfIdle === true) {
          try {
            fn();
          } catch (_) {
            // Isolate callback errors.
          }
          return;
        }
        scheduler.mutate('settle:' + String(key), fn);
      },
      cancelSettle: function (key) {
        settleCallbacks.delete(key);
        scheduler.cancel('settle:' + String(key));
      },
    };
  }

  function createOverlayRegistry() {
    var entries = new Map();
    var listeners = new Set();

    function pruneDisconnected() {
      entries.forEach(function (_, element) {
        if (element && element.isConnected === false) {
          entries.delete(element);
        }
      });
    }

    function list(kind) {
      pruneDisconnected();
      var out = [];
      entries.forEach(function (info, element) {
        if (!kind || info.kind === kind) out.push(element);
      });
      return out;
    }

    function notify() {
      if (!listeners.size) return;
      var current = list();
      Array.from(listeners).forEach(function (fn) {
        try {
          fn(current);
        } catch (_) {
          // Isolate listener errors.
        }
      });
    }

    return {
      register: function (kind, element, meta) {
        if (!element) return;
        entries.set(element, { kind: kind || 'obstruction', meta: meta || null });
        notify();
      },
      unregister: function (element) {
        if (!entries.has(element)) return false;
        entries.delete(element);
        notify();
        return true;
      },
      list: list,
      subscribe: function (fn) {
        if (typeof fn !== 'function') return function () {};
        listeners.add(fn);
        return function () {
          listeners.delete(fn);
        };
      },
    };
  }

  if (!global.AnymuxMotion) {
    var scheduler = createFrameScheduler(global);
    var phase = createMotionPhaseController(global, scheduler);
    global.AnymuxMotion = {
      SPRING_PRESETS: SPRING_PRESETS,
      FALLBACK_EASING: FALLBACK_EASING,
      springEasing: function (presetOrName, durationMs, targetGlobal) {
        return springEasing(presetOrName, durationMs, targetGlobal || global);
      },
      phase: phase,
      scheduler: scheduler,
    };
  }

  if (!global.AnymuxOverlays) {
    global.AnymuxOverlays = createOverlayRegistry();
  }
})(typeof window !== 'undefined' ? window : globalThis);
