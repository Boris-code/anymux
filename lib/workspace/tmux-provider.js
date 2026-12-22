import { sshGroupFromSessionName } from '../ssh-group.js';
/**
 * tmux workspace provider.
 *
 * Projects this machine's tmux state onto the Session/Window/Pane model. A
 * hub sees another machine's tree by calling that node's API, never by running
 * tmux remotely, so this provider is always local.
 *
 * Identity rules: sessions use #{session_id} ($N), windows #{window_id} (@N) and
 * panes #{pane_id} (%N). These are stable across renames; index is display only.
 * They are unique only within one tmux server lifetime. The hub's /n/:serverId
 * scopes the machine; persistent clients also need the workspace's instanceId.
 */

import { AppError, ErrorCode } from '../servers/errors.js';
import {
  PRESET_LAYOUTS,
  validateSessionId,
  validateWindowId,
  validatePaneId,
  validatePaneLabel,
  validatePaneKind,
  validatePanePayload,
  normalizePanePayload,
  validateWindowName,
  validateSessionName,
} from '../tmux.js';
import { requireDirection, requireKnownFields } from './validators.js';

export const TMUX_ACTIONS = Object.freeze({
  createSession: true,
  renameSession: true,
  closeSession: true,
  createWindow: true,
  renameWindow: true,
  closeWindow: true,
  splitPane: true,
  closePane: true,
  renamePane: true,
  zoomPane: true,
  breakPane: true,
  movePane: true,
  clearPane: true,
  respawnPane: true,
  tmuxLayout: true,
  capturePane: true,
  persistentAfterRestart: true,
});

/**
 * Accepts a stable session id ($N) or a session name. Older tmux builds do not
 * report #{session_id}, and getTree falls back to the name for those; accepting
 * only $N here would make such sessions visible but impossible to act on.
 */
function requireSessionTarget(sessionId) {
  if (validateSessionId(sessionId) || validateSessionName(sessionId)) return sessionId;
  throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid session id: ${sessionId}`, {
    details: { field: 'sessionId' },
  });
}

function requireWindowId(windowId) {
  if (!validateWindowId(windowId)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid window id: ${windowId}`, {
      details: { field: 'windowId' },
    });
  }
  return windowId;
}

function requirePaneId(paneId) {
  if (!validatePaneId(paneId)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid pane id: ${paneId}`, {
      details: { field: 'paneId' },
    });
  }
  return paneId;
}

function requireName(name, field, validator) {
  if (!validator(name)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid ${field}: ${name}`, { details: { field } });
  }
  return name;
}

function paneView(pane) {
  const pid = Number(pane.pid);
  const logicalOrder = Number.isInteger(pane.logicalOrder) ? pane.logicalOrder : null;
  return {
    id: pane.id,
    index: logicalOrder !== null ? logicalOrder : pane.index,
    ...(logicalOrder !== null ? { logicalOrder } : {}),
    name: pane.label || pane.command || 'shell',
    command: pane.command,
    label: pane.label || null,
    cwd: pane.cwd || '',
    pid: Number.isFinite(pid) && pid > 0 ? pid : null,
    ...(pane.title ? { title: pane.title } : {}),
    kind: pane.kind || 'terminal',
    payload: pane.payload || '',
    active: pane.active,
    ...(pane.parked ? { parked: true } : {}),
    ...(pane.physicalWindowId ? { physicalWindowId: pane.physicalWindowId } : {}),
    geometry: { x: pane.x, y: pane.y, width: pane.width, height: pane.height },
  };
}

function sortLogicalPanes(panes) {
  return [...panes].sort((a, b) => {
    const oa = Number.isInteger(a.logicalOrder) ? a.logicalOrder : null;
    const ob = Number.isInteger(b.logicalOrder) ? b.logicalOrder : null;
    if (oa !== null && ob !== null && oa !== ob) return oa - ob;
    if (oa !== null && ob === null) return -1;
    if (oa === null && ob !== null) return 1;
    if (Boolean(a.parked) !== Boolean(b.parked)) return a.parked ? 1 : -1;
    return (a.index ?? 0) - (b.index ?? 0);
  });
}

function readableTileCapacity(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w < 30 || h < 8) return 1;
  const maxCols = Math.max(1, Math.floor((w + 1) / 31));
  const maxRows = Math.max(1, Math.floor((h + 1) / 9));
  return Math.max(1, maxCols * maxRows);
}

export class TmuxProvider {
  /**
   * @param {object} options
   * @param {ReturnType<import('../tmux.js').createTmuxApi>} options.tmux
   * @param {boolean} [options.batched] read the tree with one tmux call; for a
   *   host reached over plain SSH, where every call is a round trip
   */
  constructor({ tmux, batched = false }) {
    this.tmux = tmux;
    this.batched = batched;
    this.provider = 'tmux';
    this.persistence = 'tmux';
    this.actions = TMUX_ACTIONS;
  }

  /**
   * Reads the whole tree. A session whose windows cannot be listed is reported
   * with an empty window list rather than failing the entire workspace: one
   * broken session must not blank the sidebar.
   */
  async getTree() {
    if (this.batched) return this._treeView(await this.tmux.readTree());
    const sessions = await this.tmux.listSessions();
    return Promise.all(sessions.map((session) => this._sessionFor(session)));
  }

  /**
   * The tree and its server instance from a single tmux call, or null when the
   * caller has to read them piece by piece.
   */
  async readSnapshot() {
    if (typeof this.tmux.readSnapshot !== 'function') return null;
    const snapshot = await this.tmux.readSnapshot();
    return snapshot && { instanceId: snapshot.instanceId, sessions: this._treeView(snapshot.sessions) };
  }

  _foldSessionWindows(rawWindows) {
    const hostsById = new Map();
    for (const win of rawWindows) {
      if (!win.parked) hostsById.set(win.id, { win, parkedPanes: [] });
    }
    const visibleWindows = [];
    for (const win of rawWindows) {
      const panes = Array.isArray(win.panes) ? win.panes : [];
      if (win.parked && panes.length === 1) {
        const member = panes[0];
        const host = member?.hostWindowId && member.hostWindowId !== win.id
          ? hostsById.get(member.hostWindowId)
          : null;
        if (host) {
          host.parkedPanes.push({
            ...member,
            active: false,
            parked: true,
            physicalWindowId: win.id,
          });
          continue;
        }
      }
      visibleWindows.push(win);
    }
    return visibleWindows.map((win) => {
      const hostEntry = hostsById.get(win.id);
      const onStage = (win.panes || []).map((pane) => ({
        ...pane,
        parked: false,
        physicalWindowId: win.id,
      }));
      const parkedPanes = hostEntry ? hostEntry.parkedPanes : [];
      const merged = parkedPanes.length > 0 ? sortLogicalPanes([...onStage, ...parkedPanes]) : onStage;
      const view = this._windowView(win, merged.map(paneView));
      if (parkedPanes.length > 0) {
        view.stagePaneIds = onStage.map((p) => p.id);
      }
      return view;
    });
  }

  _treeView(sessions) {
    return sessions.map((session) => {
      const rawWindows = session.windowList || [];
      const foldedWindows = this._foldSessionWindows(rawWindows);
      const tmuxWindowCount = Number.isFinite(session.windows) ? session.windows : rawWindows.length;
      return {
        id: session.id || session.name,
        name: session.name,
        ...(sshGroupFromSessionName(session.name) ? { sshGroup: sshGroupFromSessionName(session.name) } : {}),
        active: Boolean(session.attached),
        ...(session.internal ? { internal: true } : {}),
        windowCount: foldedWindows.length,
        rawWindowCount: rawWindows.length,
        tmuxWindowCount,
        lastActivity: session.lastActivity || null,
        windows: foldedWindows,
      };
    });
  }

  /** tmux has no window without a pane, so none listed means the read failed. */
  _windowView(window, panes) {
    const view = {
      id: window.id,
      index: window.index,
      name: window.name,
      active: window.active,
      bell: window.bell,
      activity: window.activity,
      zoomed: Boolean(window.zoomed),
      layout: window.layout || null,
      panes,
    };
    if (panes.length === 0) view.panesComplete = false;
    return view;
  }

  async _sessionFor(session) {
    // Sessions from an older tmux without session_id cannot be addressed
    // stably; fall back to the name so they remain visible and usable.
    const sessionId = session.id || session.name;
    const tmuxWindowCount = Number.isFinite(session.windows) ? session.windows : 0;
    const entry = {
      id: sessionId,
      name: session.name,
      ...(sshGroupFromSessionName(session.name) ? { sshGroup: sshGroupFromSessionName(session.name) } : {}),
      active: Boolean(session.attached),
      ...(session.internal ? { internal: true } : {}),
      windowCount: tmuxWindowCount,
      rawWindowCount: 0,
      tmuxWindowCount,
      lastActivity: session.lastActivity || null,
      windows: [],
    };
    try {
      const windows = await this.tmux.listWindows(sessionId);
      const rawWindows = await Promise.all(windows.map(async (window) => ({
        ...window,
        panes: await this._panesFor(window),
      })));
      entry.rawWindowCount = rawWindows.length;
      entry.windows = this._foldSessionWindows(rawWindows);
      entry.windowCount = entry.windows.length;
    } catch {
      // Keep the session visible with no windows.
      entry.windowsComplete = false;
    }
    return entry;
  }

  async _panesFor(window) {
    try {
      return await this.tmux.listPanesByWindowId(window.id);
    } catch {
      return [];
    }
  }

  async _readTreeSafe() {
    if (typeof this.tmux.readTree !== 'function') return null;
    try {
      return await this.tmux.readTree();
    } catch {
      return null;
    }
  }

  _findHostContextInTree(tree, windowId) {
    if (!Array.isArray(tree)) return null;
    for (const session of tree) {
      const rawWindows = session.windowList || [];
      const hostWin = rawWindows.find((w) => w.id === windowId && !w.parked);
      if (!hostWin) continue;
      const parkedWindows = rawWindows.filter((w) => (
        w.parked && Array.isArray(w.panes) && w.panes.length === 1 && w.panes[0]?.hostWindowId === windowId
      ));
      return { session, hostWin, parkedWindows };
    }
    return null;
  }

  _findPaneContextInTree(tree, paneId) {
    if (!Array.isArray(tree)) return null;
    for (const session of tree) {
      const rawWindows = session.windowList || [];
      for (const win of rawWindows) {
        const pane = (win.panes || []).find((p) => p.id === paneId);
        if (!pane) continue;
        const isParked = Boolean(win.parked && win.panes.length === 1 && pane.hostWindowId && pane.hostWindowId !== win.id);
        const hostWindowId = isParked ? pane.hostWindowId : win.id;
        const hostWin = rawWindows.find((w) => w.id === hostWindowId && !w.parked) || null;
        const parkedWindows = hostWin
          ? rawWindows.filter((w) => w.parked && Array.isArray(w.panes) && w.panes.length === 1 && w.panes[0]?.hostWindowId === hostWin.id)
          : [];
        return { session, win, pane, isParked: Boolean(isParked && hostWin), hostWin, parkedWindows };
      }
    }
    return null;
  }

  async _refreshHostProtection(hostWindowId, stagePanes, parkedWindows) {
    if (typeof this.tmux.armHostWindowProtection !== 'function') return;
    const stagePaneId = stagePanes.length === 1 ? stagePanes[0].id : (stagePanes.find((p) => p.active)?.id || stagePanes[0]?.id || null);
    const failoverPaneId = parkedWindows[0]?.panes?.[0]?.id || null;
    await this.tmux.armHostWindowProtection(hostWindowId, {
      stagePaneId,
      failoverPaneId,
      parkedCount: parkedWindows.length,
    }).catch(() => {});
  }

  /** One stable window lookup for terminal mounts; includes parked siblings when present. */
  async getWindowPanes(windowId) {
    requireWindowId(windowId);
    const panes = await this._mapMissing(
      () => this.tmux.listPanesByWindowId(windowId),
      ErrorCode.WINDOW_NOT_FOUND,
    );
    const hasParkingMeta = panes.some((p) => p.hostWindowId === windowId);
    if (hasParkingMeta) {
      const tree = await this._readTreeSafe();
      const ctx = this._findHostContextInTree(tree, windowId);
      if (ctx && ctx.parkedWindows.length > 0) {
        const onStage = (ctx.hostWin.panes || []).map((p) => ({ ...p, parked: false, physicalWindowId: windowId }));
        const parked = ctx.parkedWindows.map((w) => ({
          ...w.panes[0],
          active: false,
          parked: true,
          physicalWindowId: w.id,
        }));
        return sortLogicalPanes([...onStage, ...parked]).map(paneView);
      }
    }
    return panes.map((p) => paneView({ ...p, physicalWindowId: windowId }));
  }

  async createSession({ name }) {
    requireName(name, 'name', validateSessionName);
    const id = await this.tmux.createSessionReturningId(name);
    return { id, name };
  }

  async renameSession(sessionId, { name }) {
    requireSessionTarget(sessionId);
    requireName(name, 'name', validateSessionName);
    await this._mapMissing(() => this.tmux.renameSession(sessionId, name), ErrorCode.SESSION_NOT_FOUND);
    return { id: sessionId, name };
  }

  async closeSession(sessionId) {
    requireSessionTarget(sessionId);
    await this._mapMissing(() => this.tmux.killSession(sessionId), ErrorCode.SESSION_NOT_FOUND);
  }

  async createWindow(sessionId, { name } = {}) {
    requireSessionTarget(sessionId);
    if (name !== undefined && name !== null && name !== '') requireName(name, 'name', validateWindowName);
    const id = await this._mapMissing(
      () => this.tmux.createWindowReturningId(sessionId, name || undefined),
      ErrorCode.SESSION_NOT_FOUND,
    );
    return { id, name: name || null };
  }

  async renameWindow(windowId, { name }) {
    requireWindowId(windowId);
    requireName(name, 'name', validateWindowName);
    await this._mapMissing(() => this.tmux.renameWindowById(windowId, name), ErrorCode.WINDOW_NOT_FOUND);
    return { id: windowId, name };
  }

  async closeWindow(windowId) {
    requireWindowId(windowId);
    const tree = await this._readTreeSafe();
    const ctx = this._findHostContextInTree(tree, windowId);
    if (ctx && ctx.parkedWindows.length > 0) {
      if (typeof this.tmux.armHostWindowProtection === 'function') {
        await this.tmux.armHostWindowProtection(windowId, { parkedCount: 0 }).catch(() => {});
      }
      for (const pw of ctx.parkedWindows) {
        await this.tmux.killWindowById(pw.id).catch(() => {});
      }
    }
    await this._mapMissing(() => this.tmux.killWindowById(windowId), ErrorCode.WINDOW_NOT_FOUND);
  }

  /**
   * Splits an explicit pane, or the window's active pane when none is given.
   * When `mode === 'standalone'`, creates a full-size same-session parked
   * backing window (swapping it straight onto `@windowId` if `@windowId` is a
   * solo 1-pane stage) so adding new tasks never squeezes panes or hits
   * tmux's `no space for new pane`.
   */
  async splitPane(windowId, { paneId = null, direction, kind, payload, label, mode = 'split', cols = null, rows = null } = {}) {
    requireWindowId(windowId);
    if (mode !== 'split' && mode !== 'standalone') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane creation mode', { details: { field: 'mode' } });
    }
    if (kind !== undefined && kind !== 'terminal' && !validatePaneKind(kind)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane kind', { details: { field: 'kind' } });
    }
    const normalizedPayload = payload !== undefined ? normalizePanePayload(payload) : '';
    if (normalizedPayload === null) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane payload', { details: { field: 'payload' } });
    }
    if (label !== undefined && label !== null && label !== '' && !validatePaneLabel(label)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane label', { details: { field: 'label' } });
    }

    if (mode === 'standalone' && typeof this.tmux.createParkedPane === 'function') {
      if (paneId) requirePaneId(paneId);
      const tree = await this._readTreeSafe();
      const ctx = this._findHostContextInTree(tree, windowId);
      if (!ctx) throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${windowId} not found`);
      const onStage = ctx.hostWin.panes || [];
      if (onStage.length === 0) throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${windowId} has no panes`);
      const allLogical = [
        ...onStage,
        ...ctx.parkedWindows.map((w) => w.panes[0]),
      ];
      const refPane = (paneId && allLogical.find((p) => p.id === paneId))
        || onStage.find((p) => p.active)
        || onStage[0];
      const maxOrder = allLogical.reduce((max, p, idx) => {
        const val = Number.isInteger(p.logicalOrder) ? p.logicalOrder : (Number.isInteger(p.index) ? p.index : (idx + 1));
        return Math.max(max, val);
      }, 0);
      const targetCols = Number.isInteger(cols) && cols >= 2 && cols <= 2000 ? cols : ctx.hostWin.width;
      const targetRows = Number.isInteger(rows) && rows >= 2 && rows <= 2000 ? rows : ctx.hostWin.height;

      // Ensure existing on-stage pane(s) have stable logicalOrder + hostWindowId before parking/swapping.
      if (typeof this.tmux.run === 'function') {
        const tagArgs = [];
        for (let i = 0; i < onStage.length; i += 1) {
          const p = onStage[i];
          if (p.hostWindowId === windowId && Number.isInteger(p.logicalOrder)) continue;
          const ord = Number.isInteger(p.logicalOrder) ? p.logicalOrder : (Number.isInteger(p.index) ? p.index : (i + 1));
          if (tagArgs.length) tagArgs.push(';');
          tagArgs.push(
            'set-option', '-p', '-q', '-t', p.id, '@anymux_host_window', windowId,
            ';',
            'set-option', '-p', '-q', '-t', p.id, '@anymux_logical_order', String(ord),
          );
        }
        if (tagArgs.length) await this.tmux.run(tagArgs).catch(() => {});
      }

      const created = await this._mapMissing(() => this.tmux.createParkedPane({
        sessionId: ctx.session.id || ctx.session.name,
        hostWindowId: windowId,
        cwd: refPane?.cwd || '',
        cols: targetCols,
        rows: targetRows,
        label: label || '',
        order: maxOrder + 1,
        kind: kind || 'terminal',
        payload: normalizedPayload,
      }), ErrorCode.WINDOW_NOT_FOUND);

      if (onStage.length === 1 && typeof this.tmux.swapStagePane === 'function') {
        const outgoing = onStage[0];
        await this.tmux.swapStagePane({
          incomingPaneId: created.paneId,
          incomingWindowId: created.windowId,
          outgoingPaneId: outgoing.id,
          targetCols,
          targetRows,
          incomingCols: targetCols,
          incomingRows: targetRows,
        });
        // Update outgoing parked window's display name to reflect the outgoing pane's label.
        if (typeof this.tmux.run === 'function') {
          const outName = `·${String(outgoing.label || outgoing.command || 'pane').replace(/[\x00-\x1f\x7f:]+/g, ' ').trim().slice(0, 28) || 'pane'}`;
          await this.tmux.run(['rename-window', '-t', created.windowId, outName]).catch(() => {});
        }
        await this._refreshHostProtection(windowId, [{ id: created.paneId, active: true }], [
          { id: created.windowId, panes: [outgoing] },
          ...ctx.parkedWindows,
        ]);
        return {
          id: created.paneId,
          parked: false,
          physicalWindowId: windowId,
          ...(kind && kind !== 'terminal' ? { kind, payload: normalizedPayload } : {}),
        };
      }

      await this._refreshHostProtection(windowId, onStage, [
        ...ctx.parkedWindows,
        { id: created.windowId, panes: [{ id: created.paneId }] },
      ]);
      return {
        id: created.paneId,
        parked: true,
        physicalWindowId: created.windowId,
        ...(kind && kind !== 'terminal' ? { kind, payload: normalizedPayload } : {}),
      };
    }

    const splitDirection = requireDirection(direction);
    let target = paneId;
    if (target) {
      requirePaneId(target);
    } else {
      const panes = await this._mapMissing(
        () => this.tmux.listPanesByWindowId(windowId),
        ErrorCode.WINDOW_NOT_FOUND,
      );
      const active = panes.find((pane) => pane.active) || panes[0];
      if (!active) throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${windowId} has no panes`);
      target = active.id;
    }
    if (kind && kind !== 'terminal') {
      const id = await this._mapMissing(
        () => this.tmux.splitRichPane(target, { direction: splitDirection, kind, payload: normalizedPayload, label: label || '' }),
        ErrorCode.PANE_NOT_FOUND,
      );
      return { id, kind, payload: normalizedPayload };
    }
    const id = await this._mapMissing(
      () => this.tmux.splitPaneReturningId(target, splitDirection),
      ErrorCode.PANE_NOT_FOUND,
    );
    if (label) {
      await this._mapMissing(() => this.tmux.setPaneLabel(id, label), ErrorCode.PANE_NOT_FOUND);
    }
    return { id };
  }

  async updatePane(paneId, patch = {}) {
    requirePaneId(paneId);
    requireKnownFields(patch, ['label', 'active', 'kind', 'payload'], 'pane');
    if (patch.label !== undefined) {
      // Validate all fields up front so a bad patch never partially mutates tmux.
      const clearing = patch.label === null || (typeof patch.label === 'string' && patch.label.trim() === '');
      if (!clearing && !validatePaneLabel(patch.label)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane label', { details: { field: 'label' } });
      }
    }
    if (patch.kind !== undefined) {
      const clearingKind = patch.kind === null || patch.kind === '' || patch.kind === 'terminal';
      if (!clearingKind && !validatePaneKind(patch.kind)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane kind', { details: { field: 'kind' } });
      }
    }
    if (patch.payload !== undefined && !validatePanePayload(patch.payload)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane payload', { details: { field: 'payload' } });
    }
    if (patch.active !== undefined && typeof patch.active !== 'boolean') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'active must be a boolean', { details: { field: 'active' } });
    }
    if (patch.label !== undefined) {
      await this._mapMissing(() => this.tmux.setPaneLabel(paneId, patch.label), ErrorCode.PANE_NOT_FOUND);
    }
    let richResult = {};
    if (patch.kind !== undefined || patch.payload !== undefined) {
      richResult = await this._mapMissing(
        () => this.tmux.setPaneRich(paneId, { kind: patch.kind, payload: patch.payload }),
        ErrorCode.PANE_NOT_FOUND,
      );
    }
    if (patch.active) {
      await this._mapMissing(() => this.tmux.selectPane(paneId), ErrorCode.PANE_NOT_FOUND);
    }
    return { id: paneId, ...richResult };
  }

  async closePane(paneId) {
    requirePaneId(paneId);
    const tree = await this._readTreeSafe();
    const ctx = this._findPaneContextInTree(tree, paneId);
    if (ctx?.hostWin && ctx.parkedWindows.length > 0) {
      const onStage = ctx.hostWin.panes || [];
      if (!ctx.isParked && onStage.length === 1 && onStage[0].id === paneId && typeof this.tmux.swapStagePane === 'function') {
        const failoverWin = ctx.parkedWindows[0];
        const failoverPane = failoverWin.panes[0];
        const remainingParked = ctx.parkedWindows.slice(1);
        await this.tmux.swapStagePane({
          incomingPaneId: failoverPane.id,
          incomingWindowId: failoverWin.id,
          outgoingPaneId: paneId,
          targetCols: ctx.hostWin.width,
          targetRows: ctx.hostWin.height,
          incomingCols: failoverWin.width,
          incomingRows: failoverWin.height,
        });
        await this._refreshHostProtection(ctx.hostWin.id, [{ id: failoverPane.id, active: true }], remainingParked);
        await this._mapMissing(() => this.tmux.killPane(paneId), ErrorCode.PANE_NOT_FOUND);
        return;
      }
      if (ctx.isParked) {
        await this._mapMissing(() => this.tmux.killPane(paneId), ErrorCode.PANE_NOT_FOUND);
        const remainingParked = ctx.parkedWindows.filter((w) => w.id !== ctx.win.id);
        await this._refreshHostProtection(ctx.hostWin.id, onStage, remainingParked);
        return;
      }
    }
    await this._mapMissing(() => this.tmux.killPane(paneId), ErrorCode.PANE_NOT_FOUND);
  }

  /** The window's size in cells, for drawing its panes to scale. */
  async getWindowLayout(windowId) {
    requireWindowId(windowId);
    return this._mapMissing(() => this.tmux.windowSizeById(windowId), ErrorCode.WINDOW_NOT_FOUND);
  }

  /**
   * Arranges the window's panes in one of tmux's preset layouts.
   * When the window has parked backing panes, joins eligible parked panes
   * back into `@windowId` up to the readable grid capacity (`>= 30x8` per pane)
   * before applying the preset layout so Tile/LayoutPicker never crushes panes.
   */
  async setWindowLayout(windowId, { layout } = {}) {
    requireWindowId(windowId);
    if (!PRESET_LAYOUTS.includes(layout)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid layout', { details: { field: 'layout', allowed: PRESET_LAYOUTS } });
    }
    const tree = await this._readTreeSafe();
    const ctx = this._findHostContextInTree(tree, windowId);
    if (ctx && ctx.parkedWindows.length > 0 && typeof this.tmux.joinPane === 'function') {
      const onStage = ctx.hostWin.panes || [];
      const cap = readableTileCapacity(ctx.hostWin.width, ctx.hostWin.height);
      const slotsAvailable = Math.max(0, cap - onStage.length);
      const toJoin = ctx.parkedWindows.slice(0, slotsAvailable);
      const remainingParked = ctx.parkedWindows.slice(slotsAvailable);
      const anchor = onStage.find((p) => p.active)?.id || onStage[0]?.id;
      const joinedStage = [...onStage];
      if (anchor && toJoin.length > 0) {
        for (const pw of toJoin) {
          const p = pw.panes[0];
          await this.tmux.joinPane(p.id, anchor, { direction: 'horizontal', detached: true });
          joinedStage.push(p);
        }
        await this._refreshHostProtection(windowId, joinedStage, remainingParked);
      }
    }
    await this._mapMissing(() => this.tmux.selectLayoutById(windowId, layout), ErrorCode.WINDOW_NOT_FOUND);
    return { id: windowId, layout };
  }

  /** What the pane shows now; `escape` keeps colours and attributes. */
  async capturePane(paneId, { escape = false } = {}) {
    requirePaneId(paneId);
    const content = await this._mapMissing(() => this.tmux.capturePane(paneId, { escape }), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, content };
  }

  /** Moves the pane's edge by relative cells, or resizes to explicit { cols, rows }. */
  async resizePane(paneId, body = {}) {
    requirePaneId(paneId);
    if (body && (body.cols !== undefined || body.rows !== undefined)) {
      const cols = body.cols !== undefined ? Number(body.cols) : undefined;
      const rows = body.rows !== undefined ? Number(body.rows) : undefined;
      if ((cols !== undefined && (!Number.isInteger(cols) || cols < 1 || cols > 2000))
        || (rows !== undefined && (!Number.isInteger(rows) || rows < 1 || rows > 2000))) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'cols and rows must be integers between 1 and 2000');
      }
      await this._mapMissing(() => this.tmux.resizePaneTo(paneId, { cols, rows }), ErrorCode.PANE_NOT_FOUND);
      return { id: paneId, ...(cols !== undefined ? { cols } : {}), ...(rows !== undefined ? { rows } : {}) };
    }
    const { direction, amount } = body || {};
    const cells = Number(amount);
    if (!['U', 'D', 'L', 'R'].includes(direction) || !Number.isInteger(cells) || cells < 1) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'direction must be U, D, L or R and amount a positive integer',
        { details: { field: !['U', 'D', 'L', 'R'].includes(direction) ? 'direction' : 'amount' } });
    }
    await this._mapMissing(() => this.tmux.resizePane(paneId, direction, cells), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, direction, amount: cells };
  }

  /** Zooms or unzooms the pane's window (toggles when zoomed is omitted). */
  async zoomPane(paneId, { zoomed } = {}) {
    requirePaneId(paneId);
    if (zoomed !== undefined && typeof zoomed !== 'boolean') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'zoomed must be a boolean', { details: { field: 'zoomed' } });
    }
    const state = await this._mapMissing(() => this.tmux.zoomPane(paneId, zoomed), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, zoomed: state };
  }

  /** Moves a pane into its own new detached window in the same session. */
  async breakPane(paneId) {
    requirePaneId(paneId);
    const tree = await this._readTreeSafe();
    const ctx = this._findPaneContextInTree(tree, paneId);
    if (ctx?.hostWin) {
      if (ctx.isParked && typeof this.tmux.unparkWindow === 'function') {
        const cleanName = String(ctx.pane.label || ctx.win.name || '').replace(/^·+/, '').trim() || null;
        const result = await this._mapMissing(
          () => this.tmux.unparkWindow(ctx.win.id, paneId, { name: cleanName }),
          ErrorCode.PANE_NOT_FOUND,
        );
        const remainingParked = ctx.parkedWindows.filter((w) => w.id !== ctx.win.id);
        await this._refreshHostProtection(ctx.hostWin.id, ctx.hostWin.panes || [], remainingParked);
        return result;
      }
      const onStage = ctx.hostWin.panes || [];
      if (!ctx.isParked && onStage.length === 1 && ctx.parkedWindows.length > 0 && typeof this.tmux.swapStagePane === 'function' && typeof this.tmux.unparkWindow === 'function') {
        const failoverWin = ctx.parkedWindows[0];
        const failoverPane = failoverWin.panes[0];
        const remainingParked = ctx.parkedWindows.slice(1);
        await this.tmux.swapStagePane({
          incomingPaneId: failoverPane.id,
          incomingWindowId: failoverWin.id,
          outgoingPaneId: paneId,
          targetCols: ctx.hostWin.width,
          targetRows: ctx.hostWin.height,
          incomingCols: failoverWin.width,
          incomingRows: failoverWin.height,
        });
        const cleanName = String(ctx.pane.label || ctx.pane.command || '').trim() || null;
        const result = await this.tmux.unparkWindow(failoverWin.id, paneId, { name: cleanName });
        await this._refreshHostProtection(ctx.hostWin.id, [{ id: failoverPane.id, active: true }], remainingParked);
        return result;
      }
    }
    const result = await this._mapMissing(() => this.tmux.breakPane(paneId), ErrorCode.PANE_NOT_FOUND);
    if (typeof this.tmux.clearPaneParkingOptions === 'function') {
      await this.tmux.clearPaneParkingOptions(paneId);
    }
    return result;
  }

  /** Clears the pane screen and/or scrollback history. */
  async clearPane(paneId, { scope = 'all' } = {}) {
    requirePaneId(paneId);
    if (scope !== 'all' && scope !== 'history') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'scope must be all or history', { details: { field: 'scope' } });
    }
    await this._mapMissing(() => this.tmux.clearPane(paneId, { scope }), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, scope };
  }

  /** Kills any running process and respawns a fresh shell in the same pane id. */
  async respawnPane(paneId) {
    requirePaneId(paneId);
    const pane = await this.resolvePane(paneId);
    await this._mapMissing(() => this.tmux.respawnPane(paneId), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, ok: true, windowId: pane.windowId, sessionId: pane.sessionId };
  }

  /** Exchanges this pane's place with `target`'s. */
  async swapPanes(paneId, { target } = {}) {
    requirePaneId(paneId);
    requirePaneId(target);
    await this._mapMissing(() => this.tmux.swapPane(paneId, target), ErrorCode.PANE_NOT_FOUND);
    return { id: paneId, target };
  }

  /**
   * Moves a pane either into an existing target window (`targetWindowId`) or
   * into a new/moved window in a target session (`targetSessionId`).
   */
  async movePane(paneId, body = {}) {
    requirePaneId(paneId);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Move payload must be an object');
    }
    requireKnownFields(body, ['targetWindowId', 'direction', 'targetSessionId', 'windowName'], 'pane move');

    const hasTargetWindow = body.targetWindowId !== undefined && body.targetWindowId !== null;
    const hasTargetSession = body.targetSessionId !== undefined && body.targetSessionId !== null;
    if (hasTargetWindow && hasTargetSession) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Cannot specify both targetWindowId and targetSessionId', {
        details: { field: 'targetWindowId' },
      });
    }
    if (!hasTargetWindow && !hasTargetSession) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Either targetWindowId or targetSessionId is required', {
        details: { field: 'targetWindowId' },
      });
    }

    let targetWindowId = null;
    let direction = 'horizontal';
    let targetSessionInput = null;
    let windowName = null;

    if (hasTargetWindow) {
      if (!validateWindowId(body.targetWindowId)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid target window id: ${body.targetWindowId}`, {
          details: { field: 'targetWindowId' },
        });
      }
      if (body.windowName !== undefined && body.windowName !== null) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'windowName is only supported with targetSessionId', {
          details: { field: 'windowName' },
        });
      }
      targetWindowId = body.targetWindowId;
      direction = (body.direction === undefined || body.direction === null || body.direction === '')
        ? 'horizontal'
        : requireDirection(body.direction);
    } else {
      if (!validateSessionId(body.targetSessionId) && !validateSessionName(body.targetSessionId)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, `Invalid target session id: ${body.targetSessionId}`, {
          details: { field: 'targetSessionId' },
        });
      }
      if (body.direction !== undefined && body.direction !== null) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'direction is only supported with targetWindowId', {
          details: { field: 'direction' },
        });
      }
      targetSessionInput = body.targetSessionId;
      if (body.windowName !== undefined && body.windowName !== null && body.windowName !== '') {
        windowName = requireName(body.windowName, 'windowName', validateWindowName);
      }
    }

    const tree = await this._readTreeSafe();
    const hasTree = Array.isArray(tree) && tree.length > 0;

    let paneCtx = null;
    let sourceSessionId;
    let sourceWindowId;
    let sourceOnStage = [];
    let sourceParkedWindows = [];
    let sourcePaneCount = 1;
    let sourceHasParkingMeta = false;

    if (hasTree) {
      paneCtx = this._findPaneContextInTree(tree, paneId);
      if (!paneCtx) {
        throw new AppError(ErrorCode.PANE_NOT_FOUND, `Pane ${paneId} not found`);
      }
      sourceSessionId = paneCtx.session.id || paneCtx.session.name;
      sourceWindowId = paneCtx.hostWin ? paneCtx.hostWin.id : paneCtx.win.id;
      sourceOnStage = paneCtx.hostWin ? (paneCtx.hostWin.panes || []) : (paneCtx.win.panes || []);
      sourceParkedWindows = paneCtx.parkedWindows || [];
      sourcePaneCount = sourceOnStage.length + sourceParkedWindows.length;
      sourceHasParkingMeta = Boolean(
        paneCtx.isParked || paneCtx.pane.hostWindowId || Number.isInteger(paneCtx.pane.logicalOrder),
      );
    } else {
      const source = await this.resolvePane(paneId);
      sourceSessionId = source.sessionId;
      sourceWindowId = source.windowId;
      if (hasTargetWindow && targetWindowId === sourceWindowId) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Pane is already in the target window', {
          details: { field: 'targetWindowId' },
        });
      }
      if (typeof this.tmux.inspectWindowById === 'function') {
        const srcWin = await this._mapMissing(() => this.tmux.inspectWindowById(sourceWindowId), ErrorCode.WINDOW_NOT_FOUND);
        sourcePaneCount = srcWin ? srcWin.paneCount : 1;
      } else if (typeof this.tmux.listPanesByWindowId === 'function') {
        const srcPanes = await this._mapMissing(() => this.tmux.listPanesByWindowId(sourceWindowId), ErrorCode.WINDOW_NOT_FOUND);
        sourcePaneCount = srcPanes.length;
      }
    }

    if (hasTargetWindow) {
      if (targetWindowId === sourceWindowId) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Pane is already in the target window', {
          details: { field: 'targetWindowId' },
        });
      }

      let targetSessionId = null;
      let dstPaneId = null;
      let targetZoomed;

      if (hasTree) {
        const targetCtx = this._findHostContextInTree(tree, targetWindowId);
        if (!targetCtx) {
          throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${targetWindowId} not found`);
        }
        targetSessionId = targetCtx.session.id || targetCtx.session.name;
        const targetPanes = targetCtx.hostWin.panes || [];
        dstPaneId = (targetPanes.find((p) => p.active) || targetPanes[0])?.id || null;
        targetZoomed = targetCtx.hostWin.zoomed;
      }

      if (!dstPaneId) {
        if (typeof this.tmux.inspectWindowById !== 'function') {
          throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${targetWindowId} not found`);
        }
        const targetWin = await this._mapMissing(
          () => this.tmux.inspectWindowById(targetWindowId),
          ErrorCode.WINDOW_NOT_FOUND,
        );
        if (!targetWin || !targetWin.activePaneId) {
          throw new AppError(ErrorCode.WINDOW_NOT_FOUND, `Window ${targetWindowId} not found`);
        }
        targetSessionId = targetWin.sessionId;
        dstPaneId = targetWin.activePaneId;
        targetZoomed = targetWin.zoomed;
      }

      if (paneCtx?.hostWin && !paneCtx.isParked && sourceOnStage.length === 1 && sourceParkedWindows.length > 0
        && typeof this.tmux.swapStagePane === 'function') {
        const failoverWin = sourceParkedWindows[0];
        const failoverPane = failoverWin.panes[0];
        await this.tmux.swapStagePane({
          incomingPaneId: failoverPane.id,
          incomingWindowId: failoverWin.id,
          outgoingPaneId: paneId,
          targetCols: paneCtx.hostWin.width,
          targetRows: paneCtx.hostWin.height,
          incomingCols: failoverWin.width,
          incomingRows: failoverWin.height,
        });
        await this._refreshHostProtection(sourceWindowId, [{ id: failoverPane.id, active: true }], sourceParkedWindows.slice(1));
      }

      if (targetZoomed !== false && typeof this.tmux.unzoomWindowById === 'function') {
        await this._mapMissing(() => this.tmux.unzoomWindowById(targetWindowId), ErrorCode.WINDOW_NOT_FOUND);
      }

      await this._mapMissing(
        () => this.tmux.joinPane(paneId, dstPaneId, { direction, detached: true }),
        ErrorCode.PANE_NOT_FOUND,
      );

      if (sourceHasParkingMeta && typeof this.tmux.clearPaneParkingOptions === 'function') {
        await this.tmux.clearPaneParkingOptions(paneId);
      }
      if (paneCtx?.hostWin && sourceParkedWindows.length > 0) {
        if (paneCtx.isParked) {
          const remainingParked = sourceParkedWindows.filter((w) => w.id !== paneCtx.win.id);
          await this._refreshHostProtection(sourceWindowId, sourceOnStage, remainingParked);
        } else if (sourceOnStage.length > 1) {
          const remainingOnStage = sourceOnStage.filter((p) => p.id !== paneId);
          await this._refreshHostProtection(sourceWindowId, remainingOnStage, sourceParkedWindows);
        }
      }

      return {
        paneId,
        sourceWindowId,
        sourceSessionId,
        sourceWindowClosed: sourcePaneCount <= 1,
        targetSessionId,
        targetWindowId,
      };
    }

    // Move / break pane into a target session.
    let resolvedTargetSessionId = null;
    if (hasTree) {
      const targetSession = validateSessionId(targetSessionInput)
        ? tree.find((s) => s.id === targetSessionInput)
        : tree.find((s) => s.name === targetSessionInput);
      if (!targetSession) {
        throw new AppError(ErrorCode.SESSION_NOT_FOUND, `Session ${targetSessionInput} not found`);
      }
      resolvedTargetSessionId = targetSession.id || targetSession.name;
    } else {
      if (typeof this.tmux.resolveSessionId !== 'function') {
        throw new AppError(ErrorCode.SESSION_NOT_FOUND, `Session ${targetSessionInput} not found`);
      }
      resolvedTargetSessionId = await this._mapMissing(
        () => this.tmux.resolveSessionId(targetSessionInput),
        ErrorCode.SESSION_NOT_FOUND,
      );
      if (!resolvedTargetSessionId) {
        throw new AppError(ErrorCode.SESSION_NOT_FOUND, `Session ${targetSessionInput} not found`);
      }
    }

    if (sourcePaneCount <= 1) {
      if (resolvedTargetSessionId === sourceSessionId) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Pane is already the only pane in a window of this session', {
          details: { field: 'targetSessionId' },
        });
      }
      await this._mapMissing(
        () => this.tmux.moveWindowById(sourceWindowId, resolvedTargetSessionId, { detached: true }),
        ErrorCode.SESSION_NOT_FOUND,
      );
      if (windowName) {
        await this._mapMissing(() => this.tmux.renameWindowById(sourceWindowId, windowName), ErrorCode.WINDOW_NOT_FOUND);
      }
      if (sourceHasParkingMeta && typeof this.tmux.clearPaneParkingOptions === 'function') {
        await this.tmux.clearPaneParkingOptions(paneId);
      }
      return {
        paneId,
        sourceWindowId,
        sourceSessionId,
        sourceWindowClosed: false,
        targetSessionId: resolvedTargetSessionId,
        targetWindowId: sourceWindowId,
      };
    }

    if (paneCtx?.hostWin) {
      if (paneCtx.isParked && typeof this.tmux.unparkWindow === 'function') {
        const finalName = windowName || String(paneCtx.pane.label || paneCtx.win.name || '').replace(/^·+/, '').trim() || null;
        const unparked = await this._mapMissing(
          () => this.tmux.unparkWindow(paneCtx.win.id, paneId, { name: finalName }),
          ErrorCode.PANE_NOT_FOUND,
        );
        if (resolvedTargetSessionId !== sourceSessionId) {
          await this._mapMissing(
            () => this.tmux.moveWindowById(unparked.windowId, resolvedTargetSessionId, { detached: true }),
            ErrorCode.SESSION_NOT_FOUND,
          );
        }
        const remainingParked = sourceParkedWindows.filter((w) => w.id !== paneCtx.win.id);
        await this._refreshHostProtection(sourceWindowId, sourceOnStage, remainingParked);
        return {
          paneId: unparked.paneId || paneId,
          sourceWindowId,
          sourceSessionId,
          sourceWindowClosed: false,
          targetSessionId: resolvedTargetSessionId,
          targetWindowId: unparked.windowId,
        };
      }
      if (!paneCtx.isParked && sourceOnStage.length === 1 && sourceParkedWindows.length > 0
        && typeof this.tmux.swapStagePane === 'function' && typeof this.tmux.unparkWindow === 'function') {
        const failoverWin = sourceParkedWindows[0];
        const failoverPane = failoverWin.panes[0];
        await this.tmux.swapStagePane({
          incomingPaneId: failoverPane.id,
          incomingWindowId: failoverWin.id,
          outgoingPaneId: paneId,
          targetCols: paneCtx.hostWin.width,
          targetRows: paneCtx.hostWin.height,
          incomingCols: failoverWin.width,
          incomingRows: failoverWin.height,
        });
        const finalName = windowName || String(paneCtx.pane.label || paneCtx.pane.command || '').trim() || null;
        const unparked = await this.tmux.unparkWindow(failoverWin.id, paneId, { name: finalName });
        if (resolvedTargetSessionId !== sourceSessionId) {
          await this._mapMissing(
            () => this.tmux.moveWindowById(unparked.windowId, resolvedTargetSessionId, { detached: true }),
            ErrorCode.SESSION_NOT_FOUND,
          );
        }
        await this._refreshHostProtection(sourceWindowId, [{ id: failoverPane.id, active: true }], sourceParkedWindows.slice(1));
        return {
          paneId: unparked.paneId || paneId,
          sourceWindowId,
          sourceSessionId,
          sourceWindowClosed: false,
          targetSessionId: resolvedTargetSessionId,
          targetWindowId: unparked.windowId,
        };
      }
    }

    const broken = await this._mapMissing(
      () => this.tmux.breakPane(paneId, { targetSession: resolvedTargetSessionId, windowName }),
      ErrorCode.PANE_NOT_FOUND,
    );
    if (sourceHasParkingMeta && typeof this.tmux.clearPaneParkingOptions === 'function') {
      await this.tmux.clearPaneParkingOptions(broken.paneId || paneId);
    }
    if (paneCtx?.hostWin && sourceParkedWindows.length > 0) {
      const remainingOnStage = sourceOnStage.filter((p) => p.id !== paneId);
      await this._refreshHostProtection(sourceWindowId, remainingOnStage, sourceParkedWindows);
    }
    return {
      paneId: broken.paneId || paneId,
      sourceWindowId,
      sourceSessionId,
      sourceWindowClosed: false,
      targetSessionId: resolvedTargetSessionId,
      targetWindowId: broken.windowId,
    };
  }

  /**
   * Confirms a pane exists and returns what the terminal layer needs to attach.
   * The WebSocket layer must never take a pane id on trust from the client.
   */
  async resolvePane(paneId) {
    requirePaneId(paneId);
    const address = await this._mapMissing(
      () => this.tmux.getPaneAddress(paneId),
      ErrorCode.PANE_NOT_FOUND,
    );
    if (!address || address.paneId !== paneId) {
      throw new AppError(ErrorCode.PANE_NOT_FOUND, `Pane ${paneId} not found`);
    }
    return { provider: 'tmux', persistence: 'tmux', ...address };
  }

  /** Turns "can't find" stderr from tmux into the right structured error. */
  async _mapMissing(fn, code) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AppError) throw err;
      const stderr = String((err && err.stderr) || (err && err.message) || '');
      if (/can'?t find (?:session|window|pane)|no such|session not found|unknown pane/i.test(stderr)) {
        throw new AppError(code, 'The target no longer exists; refresh the workspace');
      }
      if (/no server running/i.test(stderr)) {
        throw new AppError(ErrorCode.WORKSPACE_UNAVAILABLE, 'No tmux server is running');
      }
      if (/no space for (?:a )?new pane/i.test(stderr)) {
        throw new AppError(ErrorCode.BAD_REQUEST, 'Not enough space in this window to split the pane', {
          status: 409,
          retryable: false,
          action: 'none',
        });
      }
      throw new AppError(ErrorCode.INTERNAL, 'tmux command failed');
    }
  }
}
