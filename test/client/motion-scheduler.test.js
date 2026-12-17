import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  SPRING_PRESETS as ESM_SPRING_PRESETS,
  FALLBACK_EASING as ESM_FALLBACK_EASING,
  springEasing as esmSpringEasing,
  getMotionRuntime,
} from '../../plugins/workbench/client/terminal/motion.js';
import { getOverlayRegistry } from '../../plugins/workbench/client/terminal/overlay-registry.js';

const SCHEDULER_SRC = readFileSync(new URL('../../plugins/ui/client/js/motion-scheduler.js', import.meta.url), 'utf8');

function createDom({ supportsLinear = true, hidden = false } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://panel.test/', runScripts: 'outside-only' });
  const win = dom.window;
  win.CSS = {
    supports: vi.fn((prop, val) => supportsLinear && prop === 'animation-timing-function' && val === 'linear(0, 1)'),
  };
  Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden });
  win.eval(SCHEDULER_SRC);
  return { dom, win };
}

let activeDom = null;
afterEach(() => {
  vi.useRealTimers();
  activeDom?.window.close();
  activeDom = null;
});

describe('motion-scheduler & terminal/motion ESM parity', () => {
  it('matches SPRING_PRESETS and FALLBACK_EASING verbatim between window.AnymuxMotion and ESM module', () => {
    const { dom, win } = createDom({ supportsLinear: true });
    activeDom = dom;

    expect(win.AnymuxMotion.SPRING_PRESETS).toEqual(ESM_SPRING_PRESETS);
    expect(win.AnymuxMotion.FALLBACK_EASING).toBe(ESM_FALLBACK_EASING);
    expect(ESM_SPRING_PRESETS).toEqual({
      snappy: { mass: 1, stiffness: 420, damping: 36, durationMs: 200 },
      stage: { mass: 1, stiffness: 340, damping: 32, durationMs: 240 },
      drawer: { mass: 1, stiffness: 360, damping: 34, durationMs: 220 },
    });
    expect(Object.isFrozen(win.AnymuxMotion.SPRING_PRESETS)).toBe(true);
    expect(Object.isFrozen(ESM_SPRING_PRESETS)).toBe(true);
    expect(getMotionRuntime(win)).toBe(win.AnymuxMotion);

    // Identical compiled linear() output across all presets
    for (const preset of ['snappy', 'stage', 'drawer']) {
      expect(win.AnymuxMotion.springEasing(preset)).toBe(esmSpringEasing(preset, undefined, win));
    }

    // Re-evaluating script is idempotent
    const firstMotion = win.AnymuxMotion;
    const firstOverlays = win.AnymuxOverlays;
    win.eval(SCHEDULER_SRC);
    expect(win.AnymuxMotion).toBe(firstMotion);
    expect(win.AnymuxOverlays).toBe(firstOverlays);
  });

  it('compiles 24-point analytic linear() curves when supported, caches results, and falls back when unsupported', () => {
    const supported = createDom({ supportsLinear: true });
    activeDom = supported.dom;
    const win = supported.win;

    const curve = esmSpringEasing('stage', 340, win);
    expect(curve.startsWith('linear(')).toBe(true);
    expect(curve.endsWith(')')).toBe(true);
    const samples = curve.slice('linear('.length, -1).split(',').map((s) => Number(s.trim()));
    expect(samples).toHaveLength(24);
    expect(samples[0]).toBe(0);
    expect(samples[23]).toBe(1);

    // Cached hit avoids re-probing / re-computing identical curve
    expect(esmSpringEasing('stage', 340, win)).toBe(curve);

    // Also supports custom spring parameters across underdamped, critically damped, and overdamped branches
    const critical = esmSpringEasing({ mass: 1, stiffness: 100, damping: 20, durationMs: 300 }, undefined, win);
    const overdamped = esmSpringEasing({ mass: 1, stiffness: 100, damping: 30, durationMs: 300 }, undefined, win);
    expect(critical.startsWith('linear(0,')).toBe(true);
    expect(overdamped.startsWith('linear(0,')).toBe(true);

    supported.dom.window.close();
    activeDom = null;

    const unsupported = createDom({ supportsLinear: false });
    activeDom = unsupported.dom;
    expect(unsupported.win.AnymuxMotion.springEasing('snappy')).toBe(ESM_FALLBACK_EASING);
    expect(esmSpringEasing('stage', 240, unsupported.win)).toBe(ESM_FALLBACK_EASING);
  });
});

describe('FrameScheduler 3-phase single-rAF flush', () => {
  it('runs measure -> mutate -> bridge in strict order, deduplicates by key, and supports cancel & flushNow', () => {
    const { dom, win } = createDom();
    activeDom = dom;

    const rafQueue = [];
    win.requestAnimationFrame = vi.fn((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    win.cancelAnimationFrame = vi.fn();

    const { scheduler } = win.AnymuxMotion;
    const order = [];

    scheduler.bridge('b1', () => order.push('bridge:b1'));
    scheduler.mutate('m1', () => order.push('mutate:old'));
    scheduler.mutate('m1', () => order.push('mutate:new'));
    scheduler.measure('r1', () => {
      order.push('measure:r1');
      // Enqueuing mutate from measure runs in the same frame's mutate phase
      scheduler.mutate('m2', () => order.push('mutate:from-measure'));
    });
    scheduler.measure('drop', () => order.push('should-cancel'));
    scheduler.cancel('drop');

    // Coalesced into a single rAF callback
    expect(win.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(order).toEqual([]);

    rafQueue.shift()();
    expect(order).toEqual([
      'measure:r1',
      'mutate:new',
      'mutate:from-measure',
      'bridge:b1',
    ]);

    // flushNow drains immediately and cancels pending rAF
    order.length = 0;
    scheduler.mutate('m3', () => order.push('mutate:m3'));
    scheduler.bridge('b2', () => order.push('bridge:b2'));
    scheduler.measure('r2', () => order.push('measure:r2'));
    scheduler.flushNow();
    expect(win.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['measure:r2', 'mutate:m3', 'bridge:b2']);
  });

  it('falls back to setTimeout(16) when document.hidden is true or requestAnimationFrame is unavailable', () => {
    vi.useFakeTimers();
    const { dom, win } = createDom({ hidden: true });
    activeDom = dom;
    win.requestAnimationFrame = vi.fn();

    const { scheduler } = win.AnymuxMotion;
    const ran = [];
    scheduler.mutate('hidden-task', () => ran.push('ok'));
    expect(win.requestAnimationFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(ran).toEqual(['ok']);
  });
});

describe('MotionPhaseController', () => {
  it('tracks IDLE <-> TRANSITION_ACTIVE <-> GESTURE_ACTIVE, coalesces onSettle, and arms safety auto-release', () => {
    vi.useFakeTimers();
    const { dom, win } = createDom();
    activeDom = dom;

    const { phase, scheduler } = win.AnymuxMotion;
    expect(phase.state).toBe('IDLE');
    expect(phase.isAnimating()).toBe(false);
    expect(phase.isGesturing()).toBe(false);

    const t1 = phase.beginMotion('transition', { source: 'flip', durationMs: 200 });
    expect(phase.state).toBe('TRANSITION_ACTIVE');
    expect(phase.isAnimating()).toBe(true);
    expect(phase.isGesturing()).toBe(false);

    const g1 = phase.beginMotion('gesture', { source: 'drag' });
    expect(phase.state).toBe('GESTURE_ACTIVE');
    expect(phase.isGesturing()).toBe(true);

    const calls = [];
    phase.onSettle('k1', () => calls.push('k1-old'));
    phase.onSettle('k1', () => calls.push('k1-new'));
    phase.onSettle('k2', () => calls.push('k2-cancelled'));
    phase.cancelSettle('k2');

    // Ending gesture drops back to TRANSITION_ACTIVE without draining settle yet
    expect(phase.endMotion(g1)).toBe(true);
    expect(phase.endMotion(g1)).toBe(false); // idempotent
    expect(phase.state).toBe('TRANSITION_ACTIVE');
    expect(calls).toEqual([]);

    // Ending last token drains settle once when returning to IDLE
    expect(phase.endMotion(t1)).toBe(true);
    expect(phase.state).toBe('IDLE');
    expect(calls).toEqual(['k1-new']);

    // When already IDLE, onSettle schedules via scheduler.mutate
    phase.onSettle('idle-k', () => calls.push('idle-mutated'));
    expect(calls).toEqual(['k1-new']);
    scheduler.flushNow();
    expect(calls).toEqual(['k1-new', 'idle-mutated']);

    // Safety timer auto-releases wedged transition after durationMs + 120ms
    phase.beginMotion('transition', { source: 'wedged', durationMs: 100 });
    phase.onSettle('after-wedge', () => calls.push('recovered'));
    expect(phase.isAnimating()).toBe(true);
    vi.advanceTimersByTime(219);
    expect(phase.isAnimating()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(phase.state).toBe('IDLE');
    expect(calls).toEqual(['k1-new', 'idle-mutated', 'recovered']);
  });
});

describe('OverlayRegistry', () => {
  it('registers, lists by kind, unregisters, notifies subscribers, and prunes disconnected elements', () => {
    const { dom, win } = createDom();
    activeDom = dom;
    const registry = getOverlayRegistry(win);
    expect(registry).toBe(win.AnymuxOverlays);

    const events = [];
    const unsub = registry.subscribe((items) => events.push(items.length));

    const modal = win.document.createElement('div');
    const menu = win.document.createElement('div');
    win.document.body.append(modal, menu);

    registry.register('modal', modal, { id: 'palette' });
    registry.register('menu', menu, { id: 'ctx' });
    expect(registry.list()).toEqual([modal, menu]);
    expect(registry.list('modal')).toEqual([modal]);
    expect(registry.list('menu')).toEqual([menu]);
    expect(events).toEqual([1, 2]);

    // Disconnected elements are pruned on read
    menu.remove();
    expect(registry.list()).toEqual([modal]);
    expect(registry.list('menu')).toEqual([]);

    expect(registry.unregister(modal)).toBe(true);
    expect(registry.unregister(modal)).toBe(false);
    expect(registry.list()).toEqual([]);

    unsub();
    registry.register('obstruction', modal);
    expect(events).toEqual([1, 2, 0]);
  });

  it('creates an isolated WeakMap-cached fallback runtime/registry when global script is absent', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://panel.test/' });
    activeDom = dom;
    const win = dom.window;

    const m1 = getMotionRuntime(win);
    const m2 = getMotionRuntime(win);
    expect(m1).toBe(m2);
    expect(m1.SPRING_PRESETS).toEqual(ESM_SPRING_PRESETS);

    const o1 = getOverlayRegistry(win);
    const o2 = getOverlayRegistry(win);
    expect(o1).toBe(o2);
    const el = win.document.createElement('div');
    win.document.body.append(el);
    o1.register('modal', el);
    expect(o1.list('modal')).toEqual([el]);
  });
});
