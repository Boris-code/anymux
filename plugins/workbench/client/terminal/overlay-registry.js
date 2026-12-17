// ESM bridge for the global active overlay/obstruction registry.

const fallbackRegistries = new WeakMap();

function createOverlayRegistry() {
  const entries = new Map();
  const listeners = new Set();

  const pruneDisconnected = () => {
    for (const element of entries.keys()) {
      if (element && element.isConnected === false) {
        entries.delete(element);
      }
    }
  };

  const list = (kind) => {
    pruneDisconnected();
    const out = [];
    for (const [element, info] of entries.entries()) {
      if (!kind || info.kind === kind) out.push(element);
    }
    return out;
  };

  const notify = () => {
    if (!listeners.size) return;
    const current = list();
    for (const fn of Array.from(listeners)) {
      try {
        fn(current);
      } catch {
        // Isolate listener errors.
      }
    }
  };

  return {
    register(kind, element, meta) {
      if (!element) return;
      entries.set(element, { kind: kind || 'obstruction', meta: meta || null });
      notify();
    },
    unregister(element) {
      if (!entries.has(element)) return false;
      entries.delete(element);
      notify();
      return true;
    },
    list,
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/**
 * Return window.AnymuxOverlays if loaded, or a WeakMap-cached compatible registry for `global`.
 */
export function getOverlayRegistry(global = globalThis) {
  const g = global || globalThis;
  if (g?.AnymuxOverlays) return g.AnymuxOverlays;
  if (fallbackRegistries.has(g)) return fallbackRegistries.get(g);
  const registry = createOverlayRegistry();
  fallbackRegistries.set(g, registry);
  return registry;
}
