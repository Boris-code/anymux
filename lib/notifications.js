/**
 * NotificationStore — server-side notification persistence.
 *
 * Stores task-completion notifications in a JSON file so they survive
 * service restarts and are accessible from any device/browser.
 *
 * Cleanup policy: read notifications older than 1 hour are automatically
 * removed. Unread notifications are kept indefinitely.
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const PERSIST_DEBOUNCE_MS = 2000;
const REAP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const READ_TTL_MS = 60 * 60 * 1000; // 1 hour
export const MAX_UNREAD_NOTIFICATIONS = 500;
const MAX_NOTIFICATIONS = 1000;

export const BLOCKING_ATTENTION_STATES = new Set(['waiting_attention', 'needs_you', 'permission']);
export const BLOCKING_ATTENTION_EVENTS = new Set([
  'PermissionRequest',
  'permission_wait',
  'Notification',
  'notification',
  'Elicitation',
  'elicitation',
]);
const BLOCKING_INTERACTIVE_KINDS = new Set(['approval', 'question', 'plan']);

export function isBlockingNotification(n) {
  if (!n || typeof n !== 'object') return false;
  if (BLOCKING_ATTENTION_STATES.has(n.state)) return true;
  if (BLOCKING_ATTENTION_EVENTS.has(n.event)) return true;
  if (n.interactiveKind && BLOCKING_INTERACTIVE_KINDS.has(n.interactiveKind)) return true;
  return false;
}

export function isFailureNotification(n) {
  if (!n || typeof n !== 'object') return false;
  return n.state === 'failed' || n.event === 'StopFailure' || n.event === 'stop_failure';
}

export function isPaneBoundNotification(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.paneId || n.windowId) return true;
  if (n.type === 'system' || n.source === 'automation') return false;
  return Boolean(n.session && n.windowIndex !== '' && n.windowIndex !== null && n.windowIndex !== undefined);
}

function hasValidWindowIndex(value) {
  return value !== '' && value !== null && value !== undefined;
}

export class NotificationStore {
  /**
   * @param {string} filePath — absolute path to the JSON persistence file
   */
  constructor(filePath) {
    /** @type {Array<{id: string, session: string, windowIndex: number, windowName: string, command: string, paneId: string, timestamp: number, read: boolean, readAt: number|null}>} */
    this._notifications = [];
    this._filePath = filePath;
    this._persistTimer = null;
    this._reapTimer = null;
    this._listeners = new Set();

    this._load();
  }

  /**
   * Subscribe to notification removal/read/clear mutations for real-time sync.
   * @param {(change: { action: 'remove'|'read'|'clear', ids?: string[], paneIds?: string[], windowIds?: string[], reason?: string }) => void} listener
   * @returns {() => void} unsubscribe
   */
  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  /** Start the periodic reaper that removes stale read notifications. */
  startReaper() {
    if (this._reapTimer) return;
    this._reapTimer = setInterval(() => this._reap(), REAP_INTERVAL_MS);
    this._reapTimer.unref?.();
  }

  stopReaper() {
    if (this._reapTimer) {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
    }
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
      this._persistNow();
    }
  }

  /**
   * Add a new notification.
   * For pane-bound notices, supersedes older notifications on the same pane so
   * stale prompts/completions never accumulate for one pane.
   * @param {{ id?: string, type?: string, state?: string, source?: string, event?: string, session: string, windowIndex: number|string, windowId?: string, windowName?: string, prevCommand?: string, paneId?: string, serverInstance?: string, reason?: string, interactiveKind?: string, blockKind?: string }} entry
   * @returns {object} the created notification
   */
  add(entry) {
    const paneId = entry.paneId ? String(entry.paneId) : '';
    const windowId = entry.windowId ? String(entry.windowId) : '';
    const notification = {
      id: (typeof entry.id === 'string' && entry.id.trim()) ? entry.id.trim() : randomBytes(8).toString('hex'),
      type: entry.type || 'command-complete',
      state: entry.state || '',
      source: entry.source || '',
      event: entry.event || '',
      session: entry.session,
      windowIndex: entry.windowIndex,
      windowId,
      windowName: entry.windowName || '',
      command: entry.prevCommand || '',
      paneId,
      serverInstance: entry.serverInstance || '',
      reason: entry.reason || '',
      stale: Boolean(entry.stale),
      timestamp: Number.isFinite(Number(entry.timestamp)) && Number(entry.timestamp) > 0
        ? Number(entry.timestamp)
        : Date.now(),
      read: Boolean(entry.read),
      readAt: entry.read ? Date.now() : null,
    };
    if (entry.interactiveKind) notification.interactiveKind = String(entry.interactiveKind);
    if (entry.blockKind) notification.blockKind = String(entry.blockKind);

    const supersededIds = [];
    if (this._notifications.length > 0) {
      const kept = [];
      for (const existing of this._notifications) {
        const sameId = existing.id === notification.id;
        const samePane = Boolean(paneId && existing.paneId === paneId);
        const sameWindowAgent = Boolean(
          !paneId
          && windowId
          && notification.type === 'agent-event'
          && !existing.paneId
          && existing.windowId === windowId
          && existing.type === 'agent-event'
          && existing.state === notification.state
          && existing.source === notification.source,
        );
        if (sameId || samePane || sameWindowAgent) {
          supersededIds.push(existing.id);
        } else {
          kept.push(existing);
        }
      }
      if (supersededIds.length > 0) {
        this._notifications = kept;
      }
    }

    this._notifications.unshift(notification);
    this._trim();
    this._schedulePersist();
    if (supersededIds.length > 0) {
      this._emitChange({
        action: 'remove',
        ids: supersededIds,
        ...(paneId ? { paneIds: [paneId] } : {}),
        ...(windowId && !paneId ? { windowIds: [windowId] } : {}),
        reason: 'superseded',
      });
    }
    return notification;
  }

  /** Get all notifications (newest first). */
  getAll() {
    return this._notifications;
  }

  /**
   * Mark a single notification as read.
   * @param {string} id
   * @returns {boolean} true if found and updated
   */
  markRead(id) {
    const n = this._notifications.find((n) => n.id === id);
    if (!n || n.read) return !!n;
    n.read = true;
    n.readAt = Date.now();
    this._schedulePersist();
    this._emitChange({ action: 'read', ids: [n.id] });
    return true;
  }

  /**
   * Mark all notifications for a given session + window as read.
   * @param {string} session
   * @param {number|string} windowIndex
   * @returns {number} count of newly marked
   */
  markReadByWindow(session, windowIndex) {
    const winIdx = String(windowIndex);
    const updatedIds = [];
    const now = Date.now();
    for (const n of this._notifications) {
      if (!n.read && n.session === session && String(n.windowIndex) === winIdx) {
        n.read = true;
        n.readAt = now;
        updatedIds.push(n.id);
      }
    }
    if (updatedIds.length > 0) {
      this._schedulePersist();
      this._emitChange({ action: 'read', ids: updatedIds });
    }
    return updatedIds.length;
  }

  /**
   * Remove all notifications for a given paneId (used when a pane resumes working,
   * clears permission/attention, or receives direct user confirmation).
   * @param {string} paneId
   * @returns {number} count of removed notifications
   */
  markReadByPane(paneId) {
    return this.removeByPane(paneId, { reason: 'pane-resolved' }).length;
  }

  /** Remove a single notification by ID. Returns true if removed. */
  removeById(id, { reason = 'dismissed' } = {}) {
    if (!id) return false;
    const target = String(id);
    return this._removeWhere((n) => n.id === target, { reason }).length > 0;
  }

  /** Remove notifications by an array/Set of IDs. Returns removed IDs. */
  removeIds(ids, { reason = 'dismissed' } = {}) {
    const idSet = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids.filter(Boolean).map(String) : []);
    if (idSet.size === 0) return [];
    return this._removeWhere((n) => idSet.has(n.id), { reason });
  }

  /**
   * Remove notifications associated with a single pane.
   * @param {string} paneId
   * @param {{ onlyBlocking?: boolean, excludeBlocking?: boolean, states?: string[]|Set<string>|null, reason?: string }} [options]
   * @returns {string[]} removed notification IDs
   */
  removeByPane(paneId, options = {}) {
    if (!paneId) return [];
    return this.removeByPanes([String(paneId)], options);
  }

  /**
   * Remove notifications associated with a set of panes in one atomic pass.
   * @param {Iterable<string>} paneIds
   * @param {{ onlyBlocking?: boolean, excludeBlocking?: boolean, states?: string[]|Set<string>|null, reason?: string }} [options]
   * @returns {string[]} removed notification IDs
   */
  removeByPanes(paneIds, { onlyBlocking = false, excludeBlocking = false, states = null, reason = 'pane-resolved' } = {}) {
    const paneSet = paneIds instanceof Set
      ? new Set([...paneIds].filter(Boolean).map(String))
      : new Set((Array.isArray(paneIds) ? paneIds : []).filter(Boolean).map(String));
    if (paneSet.size === 0) return [];
    const stateSet = states instanceof Set
      ? states
      : (Array.isArray(states) && states.length > 0 ? new Set(states) : null);

    return this._removeWhere((n) => {
      if (!n.paneId || !paneSet.has(n.paneId)) return false;
      const blocking = isBlockingNotification(n);
      if (onlyBlocking && !blocking) return false;
      if (excludeBlocking && blocking) return false;
      if (stateSet && !stateSet.has(n.state)) return false;
      return true;
    }, { reason, paneIds: [...paneSet] });
  }

  /**
   * Remove notifications associated with a tmux window.
   * @param {{ windowId?: string, session?: string, windowIndex?: number|string }} target
   * @param {{ onlyBlocking?: boolean, excludeBlocking?: boolean, keepBlockingPaneIds?: Set<string>|null, reason?: string }} [options]
   * @returns {string[]} removed notification IDs
   */
  removeByWindow(
    { windowId = '', session = '', windowIndex = undefined } = {},
    { onlyBlocking = false, excludeBlocking = false, keepBlockingPaneIds = null, reason = 'window-resolved' } = {},
  ) {
    const targetWinId = windowId ? String(windowId) : '';
    const targetSession = session ? String(session) : '';
    const hasWinIdx = hasValidWindowIndex(windowIndex);
    const targetWinIdx = hasWinIdx ? String(windowIndex) : '';
    if (!targetWinId && !(targetSession && hasWinIdx)) return [];

    return this._removeWhere((n) => {
      if (!isPaneBoundNotification(n)) return false;
      const matchesWindowId = Boolean(targetWinId && n.windowId && n.windowId === targetWinId);
      const matchesSessionWin = Boolean(
        targetSession && hasWinIdx
        && n.session === targetSession
        && hasValidWindowIndex(n.windowIndex)
        && String(n.windowIndex) === targetWinIdx,
      );
      if (!matchesWindowId && !matchesSessionWin) return false;

      const blocking = isBlockingNotification(n);
      if (onlyBlocking && !blocking) return false;
      if (excludeBlocking && blocking) {
        if (!keepBlockingPaneIds || !n.paneId || keepBlockingPaneIds.has(n.paneId)) {
          return false;
        }
      }
      return true;
    }, { reason, ...(targetWinId ? { windowIds: [targetWinId] } : {}) });
  }

  /**
   * Remove pane/window-bound notifications associated with a tmux session.
   * @param {string} session
   * @param {{ excludeBlocking?: boolean, keepBlockingPaneIds?: Set<string>|null, reason?: string }} [options]
   * @returns {string[]} removed notification IDs
   */
  removeBySession(session, { excludeBlocking = false, keepBlockingPaneIds = null, reason = 'session-resolved' } = {}) {
    if (!session) return [];
    const target = String(session);
    return this._removeWhere((n) => {
      if (!isPaneBoundNotification(n)) return false;
      if (n.session !== target) return false;
      if (excludeBlocking && isBlockingNotification(n)) {
        if (!keepBlockingPaneIds || !n.paneId || keepBlockingPaneIds.has(n.paneId)) {
          return false;
        }
      }
      return true;
    }, { reason });
  }

  /** Remove all pane/window-bound notifications (e.g. when all tmux sessions are closed). */
  removeAllPaneBound({ reason = 'sessions-closed' } = {}) {
    return this._removeWhere((n) => isPaneBoundNotification(n), { reason });
  }

  /**
   * Reconcile persisted notifications against the live tmux topology and fused pane states.
   * Automatically prunes closed panes/windows/sessions, prior-server entries, resolved blocking
   * prompts, superseded completions on working panes, and already-acknowledged done panes.
   */
  pruneForLiveState({
    livePaneIds = null,
    liveWindowIds = null,
    liveSessions = null,
    paneStatuses = null,
    serverInstance = '',
    beforeTimestamp = Infinity,
    excludeIds = null,
  } = {}) {
    if (this._notifications.length === 0) return [];
    const instanceMatch = String(serverInstance || '').trim().match(/^(\d+):(\d+)$/);
    const startedAtMs = instanceMatch ? Number(instanceMatch[2]) * 1000 : 0;
    const hasLivePanes = livePaneIds instanceof Set;
    const hasLiveWindows = liveWindowIds instanceof Set;
    const hasLiveSessions = liveSessions instanceof Set;
    const hasPaneStatuses = paneStatuses instanceof Map;
    const excluded = excludeIds instanceof Set ? excludeIds : null;

    return this._removeWhere((n) => {
      if (excluded && excluded.has(n.id)) return false;

      // 1. Server instance mismatch always wins (prior tmux server instance)
      if (instanceMatch && (n.type === 'agent-event' || n.paneId)) {
        const explicitMismatch = Boolean(n.serverInstance && n.serverInstance !== serverInstance);
        const legacyPreBoot = Boolean(!n.serverInstance && (n.timestamp || 0) > 0 && n.timestamp < startedAtMs - 2000);
        if (explicitMismatch || legacyPreBoot) return true;
      }

      // Guard against pruning a brand-new notification that arrived while an async poll was in flight.
      const ts = Number(n.timestamp || 0);
      if (Number.isFinite(beforeTimestamp) && ts > beforeTimestamp) return false;

      if (!isPaneBoundNotification(n)) return false;

      // 2. Closed pane / window / session
      if (n.paneId && hasLivePanes && !livePaneIds.has(n.paneId)) {
        return true;
      }
      if (!n.paneId && n.windowId && hasLiveWindows && !liveWindowIds.has(n.windowId)) {
        return true;
      }
      if (!n.paneId && !n.windowId && n.session && hasLiveSessions && !liveSessions.has(n.session)) {
        return true;
      }

      // 3. Reconcile against live fused agent status for that pane
      if (n.paneId && hasPaneStatuses) {
        const live = paneStatuses.get(n.paneId) || null;
        const blocking = isBlockingNotification(n);
        if (blocking) {
          // Blocking permission/question/plan is resolved if agent exited or moved to any non-permission status.
          if (!live || live.status !== 'permission' || live.dismissed) return true;
        } else if (live) {
          if (live.status === 'working') return true;
          if (live.status === 'done' && !live.unread) return true;
          if (live.dismissed) return true;
          if (isFailureNotification(n) && live.status !== 'failed') return true;
        }
      }

      return false;
    }, { reason: 'reconcile' });
  }

  /** Clear all notifications. */
  clearAll() {
    this._notifications = [];
    this._schedulePersist();
    this._emitChange({ action: 'clear', reason: 'clear-all' });
  }

  /**
   * Marks pane/agent notifications from prior tmux server instances as stale and read,
   * removes them from the active list, and broadcasts removal.
   */
  invalidateForServer(currentInstance) {
    const match = String(currentInstance || '').trim().match(/^(\d+):(\d+)$/);
    if (!match) return 0;
    const startedAtMs = Number(match[2]) * 1000;
    const now = Date.now();
    const removedIds = [];
    const kept = [];

    for (const n of this._notifications) {
      if (n.type !== 'agent-event' && !n.paneId) {
        kept.push(n);
        continue;
      }
      const explicitMismatch = Boolean(n.serverInstance && n.serverInstance !== currentInstance);
      const legacyPreBoot = Boolean(!n.serverInstance && (n.timestamp || 0) > 0 && n.timestamp < startedAtMs - 2000);
      if (!explicitMismatch && !legacyPreBoot) {
        kept.push(n);
        continue;
      }
      n.stale = true;
      if (!n.read) {
        n.read = true;
        n.readAt = now;
      }
      removedIds.push(n.id);
    }

    if (removedIds.length > 0) {
      this._notifications = kept;
      this._schedulePersist();
      this._emitChange({ action: 'remove', ids: removedIds, reason: 'server-restart' });
    }
    return removedIds.length;
  }

  /** Count of unread notifications. */
  unreadCount() {
    return this._notifications.filter((n) => !n.read).length;
  }

  // --- Internal ---

  _removeWhere(predicate, meta = {}) {
    if (this._notifications.length === 0) return [];
    const removedIds = [];
    const kept = [];
    for (const n of this._notifications) {
      if (predicate(n)) {
        removedIds.push(n.id);
      } else {
        kept.push(n);
      }
    }
    if (removedIds.length === 0) return [];
    this._notifications = kept;
    this._schedulePersist();
    this._emitChange({
      action: 'remove',
      ids: removedIds,
      ...(Array.isArray(meta.paneIds) && meta.paneIds.length ? { paneIds: meta.paneIds } : {}),
      ...(Array.isArray(meta.windowIds) && meta.windowIds.length ? { windowIds: meta.windowIds } : {}),
      ...(meta.reason ? { reason: meta.reason } : {}),
    });
    return removedIds;
  }

  _emitChange(change) {
    if (!change || this._listeners.size === 0) return;
    for (const listener of this._listeners) {
      try {
        listener(change);
      } catch {
        // Listener errors must never disrupt store mutations.
      }
    }
  }

  /** Deduplicate legacy persisted notifications per paneId (keeping newest first). */
  _dedupePaneNotices() {
    if (this._notifications.length <= 1) return;
    const seenPanes = new Set();
    const seenIds = new Set();
    const kept = [];
    for (const n of this._notifications) {
      if (!n || typeof n !== 'object') continue;
      if (n.id && seenIds.has(n.id)) continue;
      if (n.id) seenIds.add(n.id);
      if (n.paneId) {
        if (seenPanes.has(n.paneId)) continue;
        seenPanes.add(n.paneId);
      }
      kept.push(n);
    }
    if (kept.length !== this._notifications.length) {
      this._notifications = kept;
      this._schedulePersist();
    }
  }

  /** Remove read notifications older than READ_TTL_MS. */
  _reap() {
    const now = Date.now();
    this._removeWhere((n) => Boolean(n.read && (now - (n.readAt || 0)) >= READ_TTL_MS), { reason: 'reap' });
  }

  _trim() {
    let unread = 0;
    const kept = [];
    for (const n of this._notifications) {
      if (!n.read) {
        if (unread >= MAX_UNREAD_NOTIFICATIONS) continue;
        unread += 1;
      }
      kept.push(n);
      if (kept.length >= MAX_NOTIFICATIONS) break;
    }
    this._notifications = kept;
  }

  _load() {
    try {
      const raw = readFileSync(this._filePath, 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data)) {
        this._notifications = data;
        // Run an immediate reap + dedupe + trim to clean stale/duplicate/excess entries from disk
        this._reap();
        this._dedupePaneNotices();
        this._trim();
      }
    } catch (_e) {
      // File doesn't exist yet or is corrupt — start fresh
    }
  }

  _schedulePersist() {
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persistNow();
    }, PERSIST_DEBOUNCE_MS);
    this._persistTimer.unref?.();
  }

  _persistNow() {
    const tmp = `${this._filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      mkdirSync(dirname(this._filePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this._notifications), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this._filePath);
    } catch (_e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}
