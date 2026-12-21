/* global Terminal, FitAddon, Auth, Theme */

// === Modal Dialog ===

var _modalIdSeq = 0;

function _getModalFocusables(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.prototype.slice.call(container.querySelectorAll('*')).filter(function (node) {
    if (node.hidden || (node.closest && node.closest('[hidden]'))) return false;
    if (node.matches && node.matches('button,input,select,textarea')) return !node.disabled;
    return Boolean(node.matches && node.matches('a[href],summary,[tabindex]:not([tabindex="-1"])'));
  });
}

function _trapModalTab(e, container) {
  if (e.key !== 'Tab') return false;
  var items = _getModalFocusables(container);
  if (!items.length) {
    e.preventDefault();
    return true;
  }
  var first = items[0];
  var last = items[items.length - 1];
  var active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus();
      return true;
    }
  } else if (active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

function _restoreModalFocus(prev) {
  if (prev && prev.isConnected && typeof prev.focus === 'function') {
    try { prev.focus(); } catch (_e) { /* ignore focus errors */ }
  }
}

/**
 * Show a styled prompt dialog.
 * @param {object} opts
 * @param {string} opts.title - Dialog title
 * @param {string} [opts.placeholder] - Input placeholder
 * @param {string} [opts.value] - Initial input value
 * @param {string} [opts.confirmText] - Confirm button text (default '确定')
 * @param {string} [opts.cancelText] - Cancel button text (default '取消')
 * @returns {Promise<string|null>} Resolved with input value, or null if cancelled
 */
function showPrompt(opts) {
  return new Promise(function (resolve) {
    var prevFocus = document.activeElement;
    var titleId = 'modal-title-' + (++_modalIdSeq);

    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';

    var box = document.createElement('div');
    box.className = 'modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', titleId);

    var titleEl = document.createElement('div');
    titleEl.id = titleId;
    titleEl.className = 'modal-title';
    titleEl.textContent = opts.title || '';
    box.appendChild(titleEl);

    var input = document.createElement('input');
    input.className = 'modal-input';
    input.type = opts.type || 'text';
    input.placeholder = opts.placeholder || '';
    input.value = opts.value || '';
    if (Number.isInteger(opts.maxLength) && opts.maxLength > 0) {
      input.maxLength = opts.maxLength;
    }
    box.appendChild(input);

    var actions = document.createElement('div');
    actions.className = 'modal-actions';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'modal-btn modal-cancel';
    cancelBtn.textContent = opts.cancelText || '取消';
    actions.appendChild(cancelBtn);

    var confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'modal-btn modal-btn-primary modal-confirm';
    confirmBtn.textContent = opts.confirmText || '确定';
    actions.appendChild(confirmBtn);

    box.appendChild(actions);
    overlay.appendChild(box);

    var settled = false;
    function onDocKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      } else if (e.key === 'Tab') {
        _trapModalTab(e, box);
      }
    }
    function close(val) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onDocKeyDown, true);
      overlay.remove();
      _restoreModalFocus(prevFocus);
      resolve(val);
    }

    confirmBtn.addEventListener('click', function () { close(input.value); });
    cancelBtn.addEventListener('click', function () { close(null); });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close(null);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        close(input.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      }
    });

    document.addEventListener('keydown', onDocKeyDown, true);
    document.body.appendChild(overlay);
    input.focus();
    input.select();
  });
}

/**
 * Show a styled confirm dialog.
 * @param {object} opts
 * @param {string} opts.title - Dialog title
 * @param {string} [opts.message] - Dialog message
 * @param {string} [opts.confirmText] - Confirm button text (default '确定')
 * @param {string} [opts.cancelText] - Cancel button text (default '取消')
 * @param {boolean} [opts.danger] - Use danger style for confirm button
 * @returns {Promise<boolean>}
 */
function showConfirm(opts) {
  return new Promise(function (resolve) {
    var prevFocus = document.activeElement;
    var seq = ++_modalIdSeq;
    var titleId = 'modal-title-' + seq;

    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.dataset.modalKind = 'confirm';

    var box = document.createElement('div');
    box.className = 'modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', titleId);

    var titleEl = document.createElement('div');
    titleEl.id = titleId;
    titleEl.className = 'modal-title';
    titleEl.textContent = opts.title || '';
    box.appendChild(titleEl);

    if (opts.message) {
      var msgId = 'modal-desc-' + seq;
      var msgEl = document.createElement('div');
      msgEl.id = msgId;
      msgEl.className = 'modal-message';
      msgEl.textContent = opts.message;
      box.setAttribute('aria-describedby', msgId);
      box.appendChild(msgEl);
    }

    var actions = document.createElement('div');
    actions.className = 'modal-actions';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'modal-btn modal-cancel';
    cancelBtn.textContent = opts.cancelText || '取消';
    actions.appendChild(cancelBtn);

    var confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'modal-btn modal-confirm ' + (opts.danger ? 'modal-btn-danger' : 'modal-btn-primary');
    confirmBtn.textContent = opts.confirmText || '确定';
    actions.appendChild(confirmBtn);

    box.appendChild(actions);
    overlay.appendChild(box);

    var settled = false;
    function onDocKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(false);
      } else if (e.key === 'Enter') {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        close(document.activeElement === cancelBtn ? false : true);
      } else if (e.key === 'Tab') {
        _trapModalTab(e, box);
      }
    }

    function close(val) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onDocKeyDown, true);
      overlay.remove();
      _restoreModalFocus(prevFocus);
      resolve(val);
    }

    confirmBtn.addEventListener('click', function () { close(true); });
    cancelBtn.addEventListener('click', function () { close(false); });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close(false);
    });
    document.addEventListener('keydown', onDocKeyDown, true);

    document.body.appendChild(overlay);
    confirmBtn.focus();
  });
}

/**
 * Show a styled alert dialog.
 * @param {object} opts
 * @param {string} opts.title - Dialog title
 * @param {string} [opts.message] - Dialog message
 * @returns {Promise<void>}
 */
function showAlert(opts) {
  return new Promise(function (resolve) {
    var prevFocus = document.activeElement;
    var seq = ++_modalIdSeq;
    var titleId = 'modal-title-' + seq;

    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';

    var box = document.createElement('div');
    box.className = 'modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', titleId);

    var titleEl = document.createElement('div');
    titleEl.id = titleId;
    titleEl.className = 'modal-title';
    titleEl.textContent = opts.title || '';
    box.appendChild(titleEl);

    if (opts.message) {
      var msgId = 'modal-desc-' + seq;
      var msgEl = document.createElement('div');
      msgEl.id = msgId;
      msgEl.className = 'modal-message';
      msgEl.textContent = opts.message;
      box.setAttribute('aria-describedby', msgId);
      box.appendChild(msgEl);
    }

    var actions = document.createElement('div');
    actions.className = 'modal-actions';
    var confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'modal-btn modal-btn-primary modal-confirm';
    confirmBtn.textContent = '确定';
    actions.appendChild(confirmBtn);
    box.appendChild(actions);
    overlay.appendChild(box);

    var settled = false;
    function onDocKeyDown(e) {
      if (e.key === 'Enter' || e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Tab') {
        _trapModalTab(e, box);
      }
    }
    function close() {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onDocKeyDown, true);
      overlay.remove();
      _restoreModalFocus(prevFocus);
      resolve();
    }

    confirmBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onDocKeyDown, true);

    document.body.appendChild(overlay);
    confirmBtn.focus();
  });
}

// === API Client ===

class ApiClient {
  _handleAuth(res, path, headers) {
    if (res.status === 401) {
      return Api.handleUnauthorized(path, headers);
    }
  }

  async _throwWithBody(method, path, res) {
    let detail = '';
    try {
      const json = await res.json();
      if (json && json.error) detail = ': ' + json.error;
    } catch (_e) { /* ignore parse errors */ }
    throw new Error(`${method} ${path} failed: ${res.status}${detail}`);
  }

  async get(path) {
    const url = Api.activeUrl(path), headers = Auth.headers();
    const res = await fetch(url, { headers });
    await this._handleAuth(res, url, headers);
    if (!res.ok) {
      await this._throwWithBody('GET', path, res);
    }
    return res.json();
  }

  async post(path, body) {
    const url = Api.activeUrl(path), headers = Object.assign({ 'Content-Type': 'application/json' }, Auth.headers());
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    await this._handleAuth(res, url, headers);
    if (!res.ok) {
      await this._throwWithBody('POST', path, res);
    }
    return res.json();
  }

  async put(path, body) {
    const url = Api.activeUrl(path), headers = Object.assign({ 'Content-Type': 'application/json' }, Auth.headers());
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });
    await this._handleAuth(res, url, headers);
    if (!res.ok) {
      await this._throwWithBody('PUT', path, res);
    }
    return res.json();
  }

  async delete(path) {
    const url = Api.activeUrl(path), headers = Auth.headers();
    const res = await fetch(url, {
      method: 'DELETE',
      headers,
    });
    await this._handleAuth(res, url, headers);
    if (!res.ok) {
      await this._throwWithBody('DELETE', path, res);
    }
    return res.json();
  }
}

var api = new ApiClient();

// === State ===

function _isValidWindowIndex(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0;
  }
  return typeof value === 'string' && /^\d+$/.test(value);
}

var state = {
  currentTab: 'windows',
  currentSession: null,
  currentWindow: null,
  currentPane: null,
  sessions: [],
  windows: [],
  panes: [],
  pinsById: {},                  // { '@5': true } — fetched once on init
};

// Restore navigation state from sessionStorage
(function restoreState() {
  try {
    var saved = sessionStorage.getItem('tmux_nav_state');
    if (!saved) return;
    var s = JSON.parse(saved);
    if (s.currentTab) state.currentTab = s.currentTab;
    if (s.currentSession) state.currentSession = s.currentSession;
    if (_isValidWindowIndex(s.currentWindow)) state.currentWindow = s.currentWindow;
    if (s.currentPane) state.currentPane = s.currentPane;
  } catch (_e) { /* ignore */ }
})();

function saveNavState() {
  try {
    sessionStorage.setItem('tmux_nav_state', JSON.stringify({
      currentTab: state.currentTab,
      currentSession: state.currentSession,
      currentWindow: state.currentWindow,
      currentPane: state.currentPane,
    }));
  } catch (_e) { /* ignore */ }
}

// === Navigation state ===

function navigate(tab, params) {
  var newParams = params || {};

  // DOM attributes and old persisted state can turn null into the truthy string
  // "null". Never let an invalid value reach a window-scoped API path.
  if (
    Object.prototype.hasOwnProperty.call(newParams, 'currentWindow') &&
    !_isValidWindowIndex(newParams.currentWindow)
  ) {
    newParams.currentWindow = null;
    newParams.currentPane = null;
  }

  // Cleanup terminal when navigating away from terminal tab
  if (state.currentTab === 'terminal' && tab !== 'terminal') {
    if (typeof cleanupTerminal === 'function') {
      cleanupTerminal();
    }
  }

  // Opening a window marks its notifications read.
  var session = newParams.currentSession || state.currentSession;
  if (tab === 'terminal' && session && newParams.currentWindow != null) {
    _clearWindowNotification(session, newParams.currentWindow);
  }

  state.currentTab = tab;
  Object.assign(state, newParams);
  saveNavState();
}

// Marks the notification panel's items for this window as read.
function _clearWindowNotification(session, windowIndex) {
  if (typeof NotificationPanel !== 'undefined' && NotificationPanel._markReadByWindow) {
    NotificationPanel._markReadByWindow(session, windowIndex);
  }
}

var _ESCAPE_HTML_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, function (ch) {
    return _ESCAPE_HTML_MAP[ch];
  });
}

// === Status WebSocket ===

class StatusSocket {
  constructor() {
    this._ws = null;
    this._reconnectDelay = 1000;
    this._maxReconnectDelay = 30000;
    this._currentDelay = this._reconnectDelay;
    this.connected = false;
    this._workspaceRefreshTimer = null;
    this._lastStructureSig = null;
  }

  _scheduleWorkspaceRefresh(targetServerId) {
    var self = this;
    var sid = targetServerId || Api.activeServerId();
    if (this._workspaceRefreshTimer) {
      clearTimeout(this._workspaceRefreshTimer);
    }
    this._workspaceRefreshTimer = setTimeout(function () {
      self._workspaceRefreshTimer = null;
      if (typeof MsApp !== 'undefined' && typeof MsApp.refreshWorkspace === 'function') {
        MsApp.refreshWorkspace(sid);
      }
    }, 120);
  }

  send(payload) {
    var openState = typeof WebSocket !== 'undefined' && typeof WebSocket.OPEN === 'number' ? WebSocket.OPEN : 1;
    if (this._ws && this._ws.readyState === openState && typeof this._ws.send === 'function') {
      this._ws.send(JSON.stringify(payload));
    }
  }

  connect() {
    this._started = true;
    var protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // The status socket follows the server in view (see TerminalTarget).
    var serverId = Api.activeServerId();
    var url = protocol + '//' + location.host + Api.activeUrl('/ws/status');
    var tokenParam = Auth.wsTokenParam();
    if (tokenParam) url += '?' + tokenParam;

    this._ws = new WebSocket(url);
    var self = this;

    this._ws.onopen = function () {
      self._currentDelay = self._reconnectDelay;
      self.connected = true;
      // Fetch server-side notifications on connect/reconnect
      if (typeof NotificationPanel !== 'undefined' && NotificationPanel.refresh) {
        NotificationPanel.refresh();
      }
      if (typeof DockSync !== 'undefined' && DockSync.syncServer) {
        DockSync.syncServer(serverId);
      }
      if (typeof ScratchDrawer !== 'undefined' && typeof ScratchDrawer.onStatusReconnect === 'function') {
        ScratchDrawer.onStatusReconnect(serverId);
      }
      if (typeof AgentStatus !== 'undefined' && AgentStatus.fetch) {
        AgentStatus.fetch(serverId);
      }
      if (typeof PerfTelemetry !== 'undefined' && typeof PerfTelemetry.onStatusConnect === 'function') {
        PerfTelemetry.onStatusConnect(serverId);
      }
    };

    this._ws.onmessage = function (event) {
      try {
        var data = JSON.parse(event.data);
        if (data && data.type === 'dock-changed') {
          if (typeof DockSync !== 'undefined' && DockSync.handleServerEvent) {
            DockSync.handleServerEvent(Object.assign({}, data, { serverId: serverId }));
          }
          return;
        }
        if (data && data.type === 'scratch-drawer-changed') {
          if (typeof ScratchDrawer !== 'undefined' && typeof ScratchDrawer.handleStatusEvent === 'function') {
            ScratchDrawer.handleStatusEvent(Object.assign({}, data, { serverId: serverId }));
          }
          return;
        }
        if (data && data.type === 'agent-status') {
          if (typeof AgentStatus !== 'undefined' && AgentStatus.setSnapshot) {
            AgentStatus.setSnapshot(serverId, data.data);
          }
          return;
        }
        if (data && data.type === 'perf-telemetry') {
          if (typeof PerfTelemetry !== 'undefined' && typeof PerfTelemetry.setSnapshot === 'function') {
            PerfTelemetry.setSnapshot(serverId, data.data);
          }
          return;
        }
        if (data && data.type === 'notifications') {
          // Server-pushed notifications — forward to NotificationPanel
          if (typeof NotificationPanel !== 'undefined' && NotificationPanel.handleServerPush) {
            NotificationPanel.handleServerPush(data.data);
          }
          return;
        }
        if (data && (data.type === 'open-file' || data.type === 'open-url' || data.type === 'open-git')) {
          // `anymux open` from a pane, handled by whichever plugin opens that kind
          // Dock documents are stored even in a background browser tab. Other
          // open requests remain visible-tab actions. Capture the socket's host.
          var opener = typeof PanelSlots !== 'undefined' ? PanelSlots.openers.get(data.type) : null;
          if (opener && (document.visibilityState === 'visible' || data.type === 'open-git' || (data.type === 'open-file' && data.placement === 'dock'))) {
            opener.run(Object.assign({}, data, { serverId: serverId }));
          }
          return;
        }
        if (data && data.type === 'pane-git-changed') {
          window.dispatchEvent(new CustomEvent('pane-git-changed', { detail: Object.assign({}, data, { serverId: serverId }) }));
          return;
        }
        if (data && (data.type === 'team-updated' || data.type === 'mail-arrived' || data.type === 'gate-pending' || data.type === 'gate-resolved')) {
          window.dispatchEvent(new CustomEvent('anymux:orchestration-event', { detail: Object.assign({}, data, { serverId: serverId }) }));
          return;
        }
        if (data && data.type === 'workspace-changed') {
          self._scheduleWorkspaceRefresh(serverId);
          return;
        }
        if (data && data.type === 'pane-cmd') {
          if (typeof FabScene !== 'undefined') {
            var scenes = FabScene.loadScenes();
            var sceneId = FabScene.matchScene(data.cmd, scenes);
            // Store for drawer mount (pane-cmd may arrive before drawer exists)
            if (!window._paneSceneMap) window._paneSceneMap = {};
            window._paneSceneMap[data.paneId] = sceneId;
            // Update drawer if already mounted
            if (window._fabDrawerInstance) {
              window._fabDrawerInstance.setScene(sceneId);
            }
          }
          return;
        }
        self._handleStatusUpdate(data, serverId);
      } catch (_e) {
        // Ignore parse errors
      }
    };

    this._ws.onclose = function () {
      self.connected = false;
      self._scheduleReconnect();
    };

    this._ws.onerror = function () {
      if (self._ws) {
        self._ws.close();
      }
    };
  }

  _handleStatusUpdate(raw, serverId) {
    // Server sends { type, data: { sessions, ... } } — unwrap if needed
    var data = (raw && raw.data && raw.data.sessions !== undefined) ? raw.data : raw;

    if (data && data.sessions !== undefined) {
      // Build pane scene map only on mobile or while the keypad drawer is active,
      // and prune stale pane IDs so closed panes never leak across status ticks.
      var wantsScenes = typeof FabScene !== 'undefined' && (
        Boolean(window._fabDrawerInstance)
        || (typeof MobileUI !== 'undefined' && typeof MobileUI.isMobile === 'function' && MobileUI.isMobile())
        || Boolean(document.querySelector('.fab-drawer'))
      );
      if (wantsScenes) {
        var nextSceneMap = {};
        var allScenes = FabScene.loadScenes();
        data.sessions.forEach(function (s) {
          (s.windowDetails || []).forEach(function (w) {
            (w.panes || []).forEach(function (p) {
              if (p.id && p.command) {
                nextSceneMap[p.id] = FabScene.matchScene(p.command, allScenes);
              } else if (p.id && window._paneSceneMap && window._paneSceneMap[p.id]) {
                nextSceneMap[p.id] = window._paneSceneMap[p.id];
              }
            });
          });
        });
        window._paneSceneMap = nextSceneMap;
      } else if (window._paneSceneMap) {
        var livePaneIds = {};
        data.sessions.forEach(function (s) {
          (s.windowDetails || []).forEach(function (w) {
            (w.panes || []).forEach(function (p) {
              if (p.id) livePaneIds[p.id] = true;
            });
          });
        });
        Object.keys(window._paneSceneMap).forEach(function (pid) {
          if (!livePaneIds[pid]) delete window._paneSceneMap[pid];
        });
      }

      var structureSig = data.sessions.map(function (s) {
        var sid = s.id || s.name || '';
        var wins = (s.windowDetails || []).map(function (w) {
          var wid = w.id || String(w.index || '');
          var pids = (w.panes || []).map(function (p) { return p.id || ''; }).join(',');
          return wid + '[' + pids + ']';
        }).join(';');
        return sid + '{' + wins + '}';
      }).join('|');
      if (this._lastStructureSig !== null && structureSig !== this._lastStructureSig) {
        this._scheduleWorkspaceRefresh(serverId || Api.activeServerId());
      }
      this._lastStructureSig = structureSig;

      // Blocks read pane commands and listening ports from the latest snapshot.
      window.__anymuxStatus = data;
    }
  }

  _scheduleReconnect() {
    var self = this;
    this._reconnectTimer = setTimeout(function () {
      self._reconnectTimer = null;
      self._currentDelay = Math.min(
        self._currentDelay * 2,
        self._maxReconnectDelay
      );
      self.connect();
    }, this._currentDelay);
  }

  /** Reconnects at once to the server now in view (fired by TerminalTarget). */
  retarget() {
    if (!this._started) return;
    var old = this._ws;
    this._ws = null;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._workspaceRefreshTimer) {
      clearTimeout(this._workspaceRefreshTimer);
      this._workspaceRefreshTimer = null;
    }
    this._lastStructureSig = null;
    if (old) {
      old.onopen = null;
      old.onclose = null;
      old.onerror = null;
      old.onmessage = null;
      try { old.close(); } catch (_e) { /* already closed */ }
    }
    this._currentDelay = this._reconnectDelay;
    this.connect();
  }
}

// === Init ===

var statusSocket = new StatusSocket();
window.StatusSocket = statusSocket;
window.addEventListener('terminal-target-server', function () { statusSocket.retarget(); });

function init() {
  // Auth check: verify token (or detect if auth is enabled)
  var headers = Auth.headers();
  fetch('/api/auth/check', { headers: headers })
    .then(async function (res) {
      var hasWindow = typeof window !== 'undefined';
      if (res.status === 401) {
        var prev = hasWindow ? window.__prevAuthToken : null;
        var current = typeof Auth.getToken === 'function' ? Auth.getToken() : '';
        if (prev && prev !== current) {
          window.__prevAuthToken = null;
          var prevHeaders = { Authorization: 'Bearer ' + prev };
          try {
            var retry = await fetch('/api/auth/check', { headers: prevHeaders });
            if (retry && retry.ok) {
              if (typeof Auth.setToken === 'function') Auth.setToken(prev);
              _startApp();
              return;
            }
          } catch (_e) { /* fall through to unauthorized handling */ }
        }
        if (!await Api.handleUnauthorized('/api/auth/check', headers)) _startApp();
        return;
      }
      if (hasWindow) window.__prevAuthToken = null;
      _startApp();
    })
    .catch(function () {
      _startApp();
    });
}

function _startApp() {
  // Fetch pinned window ids once on startup (non-fatal), from the server in view when it runs pins.
  if ((typeof PanelSlots === 'undefined' || PanelSlots.hasPlugin('pins', Api.activeServerId()))) api.get('/api/pins').then(function (res) {
    state.pinsById = {};
    var pins = res && res.data && res.data.pins ? res.data.pins : [];
    pins.forEach(function (id) { state.pinsById[id] = true; });
  }).catch(function () { /* non-fatal */ });
  statusSocket.connect();
}

function _isMacShortcutPlatform() {
  return typeof navigator !== 'undefined' && /(Mac|iPhone|iPad|iPod)/i.test(navigator.platform || navigator.userAgent || '');
}

document.addEventListener('keydown', function (e) {
  var isMac = _isMacShortcutPlatform();
  // On macOS, panel shortcuts use ⌘ (metaKey && !ctrlKey) so Ctrl+K (kill-to-EOL) and
  // Ctrl+L (clear-screen) pass untouched to zsh/vim/tmux/Claude/Codex.
  var primaryMod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey || e.metaKey);
  var lowerKey = String(e.key || '').toLowerCase();
  if (primaryMod && !e.shiftKey && !e.altKey && lowerKey === 'k') {
    e.preventDefault();
    if (typeof CommandPalette !== 'undefined') CommandPalette.open();
  }
  // ⌘⇧O (macOS) / Ctrl+Shift+O: open file from tmux paste buffer
  if (primaryMod && e.shiftKey && !e.altKey && lowerKey === 'o') {
    e.preventDefault();
    if (typeof _openFilePreviewFromBuffer === 'function') {
      _openFilePreviewFromBuffer();
    } else if (typeof FilePreview !== 'undefined' && state.currentPane) {
      FilePreview.openFromBuffer(state.currentPane);
    }
  }
  // ⌘L (macOS) / Ctrl+L: toggle layout picker (both legacy terminal and native workbench)
  if (primaryMod && lowerKey === 'l' && !e.shiftKey && !e.altKey) {
    var hasLegacyTerm = state.currentTab === 'terminal' && state.currentSession && _isValidWindowIndex(state.currentWindow);
    var hasNativeTerm = typeof TerminalTarget !== 'undefined' && Boolean(TerminalTarget.windowId) && document.body.classList.contains('terminal-active');
    if (hasLegacyTerm || hasNativeTerm) {
      e.preventDefault();
      if (typeof LayoutPicker !== 'undefined') LayoutPicker.toggle();
    }
  }
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
