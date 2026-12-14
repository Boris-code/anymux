import { normalizeAddress } from './router.js';

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 60_000;

export class MailboxNotifier {
  constructor({
    store,
    pointerDelivery = null,
    onEvent = () => {},
    defaultWaitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  } = {}) {
    if (!store) throw new Error('MailboxNotifier requires store');
    this.store = store;
    this.pointerDelivery = pointerDelivery;
    this.onEvent = onEvent;
    this.defaultWaitTimeoutMs = defaultWaitTimeoutMs;
    this._waitersByAddr = new Map(); // addr -> Set<waiter>
    this._disposed = false;
  }

  getWaiters(mailboxAddr) {
    const clean = normalizeAddress(mailboxAddr);
    return this._waitersByAddr.get(clean);
  }

  _addWaiter(addrs, waiter) {
    for (const addr of addrs) {
      let set = this._waitersByAddr.get(addr);
      if (!set) {
        set = new Set();
        this._waitersByAddr.set(addr, set);
      }
      set.add(waiter);
    }
  }

  _removeWaiter(waiter) {
    if (waiter.timer != null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = null;
    }
    for (const addr of waiter.addrs) {
      const set = this._waitersByAddr.get(addr);
      if (set) {
        set.delete(waiter);
        if (!set.size) this._waitersByAddr.delete(addr);
      }
    }
  }

  waitForMessages({
    addr,
    aliasAddrs = [],
    types = [],
    replyTo = '',
    timeoutMs = this.defaultWaitTimeoutMs,
    markRead = true,
    ackBatchId = null,
    cliCommand = 'anymux',
    signal = null,
  } = {}) {
    const cleanReplyTo = String(replyTo || '').trim();
    const initial = this.store.checkInbox({
      addr,
      aliasAddrs,
      types,
      replyTo: cleanReplyTo,
      unreadOnly: true,
      markRead,
      ackBatchId,
      cliCommand,
    });
    if (initial.messages.length > 0 || this._disposed) {
      return Promise.resolve({ ...initial, timedOut: false });
    }
    if (signal?.aborted) {
      return Promise.resolve({ messages: [], batchId: null, formatted: '', timedOut: false, aborted: true });
    }

    const watchAddrs = [...new Set([addr, ...(Array.isArray(aliasAddrs) ? aliasAddrs : [])].filter(Boolean).map(normalizeAddress))];
    const cleanTypes = (Array.isArray(types) ? types : []).map((t) => String(t || '').trim()).filter(Boolean);
    const waitMs = Math.max(10, Math.min(MAX_WAIT_TIMEOUT_MS, Number(timeoutMs) || this.defaultWaitTimeoutMs));

    return new Promise((resolve) => {
      const waiter = {
        addrs: watchAddrs,
        types: cleanTypes,
        replyTo: cleanReplyTo,
        timer: null,
        signal,
        onAbort: null,
        done: false,
        finish: (timedOut, aborted = false) => {
          if (waiter.done) return;
          waiter.done = true;
          this._removeWaiter(waiter);
          if (aborted) {
            resolve({ messages: [], batchId: null, formatted: '', timedOut: false, aborted: true });
            return;
          }
          if (timedOut) {
            resolve({ messages: [], batchId: null, formatted: '', timedOut: true });
            return;
          }
          try {
            const batch = this.store.checkInbox({
              addr,
              aliasAddrs,
              types: cleanTypes,
              replyTo: cleanReplyTo,
              unreadOnly: true,
              markRead,
              cliCommand,
            });
            resolve({ ...batch, timedOut: false });
          } catch {
            resolve({ messages: [], batchId: null, formatted: '', timedOut: false });
          }
        },
      };

      if (signal) {
        waiter.onAbort = () => waiter.finish(false, true);
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      waiter.timer = setTimeout(() => waiter.finish(true), waitMs);
      waiter.timer.unref?.();
      this._addWaiter(watchAddrs, waiter);
    });
  }

  notifyMessageArrived(toAddr, messageType = 'status', meta = {}) {
    if (this._disposed) return;
    const cleanAddr = normalizeAddress(toAddr);
    this.onEvent({
      type: 'mail-arrived',
      toAddr: cleanAddr,
      messageType: String(messageType || 'status'),
    });

    const waiters = this._waitersByAddr.get(cleanAddr);
    const incomingReplyTo = String(meta?.replyTo || '').trim();
    const matching = waiters
      ? [...waiters].filter((w) =>
          (!w.types.length || w.types.includes(messageType))
          && (!w.replyTo || w.replyTo === incomingReplyTo))
      : [];

    if (matching.length > 0) {
      queueMicrotask(() => {
        for (const w of matching) w.finish(false);
      });
      return;
    }

    const reservedTypes = new Set();
    if (waiters) {
      for (const w of waiters) {
        if (!w.replyTo) {
          for (const t of w.types) reservedTypes.add(t);
        }
      }
    }

    if (this.pointerDelivery) {
      queueMicrotask(() => {
        void this.pointerDelivery.deliverForAddress(cleanAddr, reservedTypes.size ? reservedTypes : null);
      });
    }
  }

  dispose() {
    this._disposed = true;
    const all = new Set();
    for (const set of this._waitersByAddr.values()) {
      for (const w of set) all.add(w);
    }
    for (const w of all) w.finish(true);
    this._waitersByAddr.clear();
  }
}
