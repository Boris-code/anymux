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
  return {
    id: pane.id,
    index: pane.index,
    name: pane.label || pane.command || 'shell',
    command: pane.command,
    label: pane.label || null,
    cwd: pane.cwd || '',
    pid: Number.isFinite(pid) && pid > 0 ? pid : null,
    ...(pane.title ? { title: pane.title } : {}),
    kind: pane.kind || 'terminal',
    payload: pane.payload || '',
    active: pane.active,
    geometry: { x: pane.x, y: pane.y, width: pane.width, height: pane.height },
  };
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

  _treeView(sessions) {
    return sessions.map((session) => ({
      id: session.id || session.name,
      name: session.name,
      ...(sshGroupFromSessionName(session.name) ? { sshGroup: sshGroupFromSessionName(session.name) } : {}),
      active: Boolean(session.attached),
      ...(session.internal ? { internal: true } : {}),
      windowCount: Number.isFinite(session.windows) ? session.windows : 0,
      lastActivity: session.lastActivity || null,
      windows: session.windowList.map((window) => this._windowView(window, window.panes.map(paneView))),
    }));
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
    const entry = {
      id: sessionId,
      name: session.name,
      ...(sshGroupFromSessionName(session.name) ? { sshGroup: sshGroupFromSessionName(session.name) } : {}),
      active: Boolean(session.attached),
      ...(session.internal ? { internal: true } : {}),
      windowCount: Number.isFinite(session.windows) ? session.windows : 0,
      lastActivity: session.lastActivity || null,
      windows: [],
    };
    try {
      const windows = await this.tmux.listWindows(sessionId);
      entry.windows = await Promise.all(windows.map(async (window) => this._windowView(window, await this._panesFor(window))));
    } catch {
      // Keep the session visible with no windows.
      entry.windowsComplete = false;
    }
    return entry;
  }

  async _panesFor(window) {
    try {
      return (await this.tmux.listPanesByWindowId(window.id)).map(paneView);
    } catch {
      return [];
    }
  }

  /** One stable window lookup for terminal mounts; avoids a full tree scan. */
  async getWindowPanes(windowId) {
    requireWindowId(windowId);
    const panes = await this._mapMissing(
      () => this.tmux.listPanesByWindowId(windowId),
      ErrorCode.WINDOW_NOT_FOUND,
    );
    return panes.map(paneView);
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
    await this._mapMissing(() => this.tmux.killWindowById(windowId), ErrorCode.WINDOW_NOT_FOUND);
  }

  /** Splits an explicit pane, or the window's active pane when none is given. */
  async splitPane(windowId, { paneId = null, direction, kind, payload, label } = {}) {
    requireWindowId(windowId);
    const splitDirection = requireDirection(direction);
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
    await this._mapMissing(() => this.tmux.killPane(paneId), ErrorCode.PANE_NOT_FOUND);
  }

  /** The window's size in cells, for drawing its panes to scale. */
  async getWindowLayout(windowId) {
    requireWindowId(windowId);
    return this._mapMissing(() => this.tmux.windowSizeById(windowId), ErrorCode.WINDOW_NOT_FOUND);
  }

  /** Arranges the window's panes in one of tmux's preset layouts. */
  async setWindowLayout(windowId, { layout } = {}) {
    requireWindowId(windowId);
    if (!PRESET_LAYOUTS.includes(layout)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid layout', { details: { field: 'layout', allowed: PRESET_LAYOUTS } });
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
    return this._mapMissing(() => this.tmux.breakPane(paneId), ErrorCode.PANE_NOT_FOUND);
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
