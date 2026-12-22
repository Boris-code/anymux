(function (global) {
  var UI_PREFS_KEY = 'tmux_ui_prefs';
  var PERSISTED_UI_KEYS = [
    'sidebarCollapsed',
    'sidebarWidth',
    'expandedSessionIdsByServer',
    'terminalModeByServer',
    'lastStatusServerId',
    'lastStatusSection',
    'showPerformance',
    'showAgents',
    'showClaude',
    'showCodex',
    'agentQuotaMode',
    'agentQuotaMetric',
    'agentQuotaHiddenProviders',
  ];
  var MONITOR_VISIBILITY_KEYS = ['showPerformance', 'showAgents'];
  var REQUEST_MAPS = { workspace: 'workspaceByServerId', metrics: 'metricsByServerId' };
  var SIDEBAR_MIN_WIDTH = 220;
  var SIDEBAR_MAX_WIDTH = 420;
  var SIDEBAR_DEFAULT_WIDTH = 272;
  var TERMINAL_MODES = ['tab', 'split'];
  var QUOTA_MODES = ['always', 'warn-only', 'off'];
  var QUOTA_METRICS = ['used', 'remaining'];

  var listeners = [];
  var tokenSeq = 0;
  var batchDepth = 0;
  var batchDirty = false;
  var batchHasStateChange = false;
  // Session-local manual overrides for multi-pane window expansion:
  // serverId -> { [windowId]: 'expanded' | 'collapsed' }.
  var windowExpandOverrides = Object.create(null);
  var state = initialState();

  function initialState() {
    return {
      route: {},
      entities: {
        serversById: {},
        healthByServerId: {},
        workspaceByServerId: {},
        metricsByServerId: {},
      },
      ui: {
        sidebarCollapsed: true,
        sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
        // Keyed by server: tmux session ids like $3 repeat across servers.
        expandedSessionIdsByServer: {},
        terminalModeByServer: {},
        lastStatusServerId: null,
        lastStatusSection: null,
        showPerformance: true,
        showAgents: true,
        showClaude: true,
        showCodex: true,
        agentQuotaMode: 'always',
        agentQuotaMetric: 'used',
        agentQuotaHiddenProviders: [],
        pendingDialog: null,
      },
      requests: {
        workspaceByServerId: {},
        metricsByServerId: {},
      },
    };
  }

  function assign(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src) continue;
      Object.keys(src).forEach(function (k) {
        target[k] = src[k];
      });
    }
    return target;
  }

  function omit(map, key) {
    var out = {};
    Object.keys(map || {}).forEach(function (k) {
      if (k !== key) out[k] = map[k];
    });
    return out;
  }

  function pick(map, allowedKeys) {
    var out = {};
    Object.keys(map || {}).forEach(function (k) {
      if (allowedKeys.indexOf(k) >= 0) out[k] = map[k];
    });
    return out;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function dedupeStrings(arr) {
    var seen = Object.create(null);
    var out = [];
    (arr || []).forEach(function (item) {
      if (typeof item === 'string' && item !== '' && !seen[item]) {
        seen[item] = true;
        out.push(item);
      }
    });
    return out;
  }

  function getLocalStorage() {
    try {
      if (global && global.localStorage) return global.localStorage;
    } catch (_e) {}
    return null;
  }

  function getState() {
    return state;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function notify(meta) {
    var payload = meta || { kind: 'state' };
    if (batchDepth > 0) {
      batchDirty = true;
      if (payload.kind !== 'request') batchHasStateChange = true;
      return;
    }
    listeners.slice().forEach(function (fn) {
      try {
        fn(state, payload);
      } catch (_e) {}
    });
  }

  function batch(fn) {
    if (typeof fn !== 'function') return undefined;
    batchDepth += 1;
    try {
      return fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0 && batchDirty) {
        var kind = batchHasStateChange ? 'state' : 'request';
        batchDirty = false;
        batchHasStateChange = false;
        notify({ kind: kind });
      }
    }
  }

  function patchEntities(patch) {
    state = assign({}, state, { entities: assign({}, state.entities, patch) });
  }

  function patchRequests(patch) {
    state = assign({}, state, { requests: assign({}, state.requests, patch) });
  }

  function setEntity(mapName, key, value) {
    var next = assign({}, state.entities[mapName]);
    next[key] = value;
    var patch = {};
    patch[mapName] = next;
    patchEntities(patch);
    notify();
  }

  function setRoute(route) {
    state = assign({}, state, { route: route || {} });
    notify();
  }

  function setServers(list) {
    var byId = {};
    var ids = [];
    (list || []).forEach(function (server) {
      if (server && server.id !== undefined && server.id !== null) {
        byId[server.id] = server;
        ids.push(String(server.id));
      }
    });
    // Drop derived state for servers that no longer exist, or a deleted server
    // keeps haunting the UI with stale health and workspace data.
    state = assign({}, state, {
      entities: {
        serversById: byId,
        healthByServerId: pick(state.entities.healthByServerId, ids),
        workspaceByServerId: pick(state.entities.workspaceByServerId, ids),
        metricsByServerId: pick(state.entities.metricsByServerId, ids),
      },
      requests: {
        workspaceByServerId: pick(state.requests.workspaceByServerId, ids),
        metricsByServerId: pick(state.requests.metricsByServerId, ids),
      },
    });
    notify();
  }

  function setHealth(serverId, health) {
    setEntity('healthByServerId', serverId, health);
  }

  function setWorkspace(serverId, workspace) {
    setEntity('workspaceByServerId', serverId, workspace);
  }

  function setMetrics(serverId, metrics) {
    setEntity('metricsByServerId', serverId, metrics);
  }

  function removeServer(serverId) {
    if (serverId && windowExpandOverrides[serverId]) {
      delete windowExpandOverrides[serverId];
    }
    state = assign({}, state, {
      entities: {
        serversById: omit(state.entities.serversById, serverId),
        healthByServerId: omit(state.entities.healthByServerId, serverId),
        workspaceByServerId: omit(state.entities.workspaceByServerId, serverId),
        metricsByServerId: omit(state.entities.metricsByServerId, serverId),
      },
      requests: {
        workspaceByServerId: omit(state.requests.workspaceByServerId, serverId),
        metricsByServerId: omit(state.requests.metricsByServerId, serverId),
      },
    });
    notify();
  }

  function persistUiPrefs() {
    var store = getLocalStorage();
    if (!store) return;
    var out = {};
    PERSISTED_UI_KEYS.forEach(function (k) {
      out[k] = state.ui[k];
    });
    try {
      store.setItem(UI_PREFS_KEY, JSON.stringify(out));
    } catch (_e) {}
  }

  function normalizeMonitorVisibility(ui, patch) {
    if (typeof ui.showPerformance !== 'boolean') ui.showPerformance = true;
    if (typeof ui.showAgents !== 'boolean') ui.showAgents = true;
    if (QUOTA_MODES.indexOf(ui.agentQuotaMode) < 0) ui.agentQuotaMode = 'always';
    if (QUOTA_METRICS.indexOf(ui.agentQuotaMetric) < 0) ui.agentQuotaMetric = 'used';
    ui.agentQuotaHiddenProviders = dedupeStrings(ui.agentQuotaHiddenProviders);

    var p = patch || {};
    var hasLegacyPatch = Object.prototype.hasOwnProperty.call(p, 'showClaude')
      || Object.prototype.hasOwnProperty.call(p, 'showCodex');

    if (hasLegacyPatch && !Object.prototype.hasOwnProperty.call(p, 'agentQuotaHiddenProviders')) {
      var hidden = ui.agentQuotaHiddenProviders.slice();
      if (Object.prototype.hasOwnProperty.call(p, 'showClaude') && typeof p.showClaude === 'boolean') {
        hidden = hidden.filter(function (id) { return id !== 'claude'; });
        if (!p.showClaude) hidden.push('claude');
      }
      if (Object.prototype.hasOwnProperty.call(p, 'showCodex') && typeof p.showCodex === 'boolean') {
        hidden = hidden.filter(function (id) { return id !== 'codex'; });
        if (!p.showCodex) hidden.push('codex');
      }
      ui.agentQuotaHiddenProviders = hidden;
    }

    if (hasLegacyPatch && !Object.prototype.hasOwnProperty.call(p, 'showAgents')) {
      var cOn = typeof ui.showClaude === 'boolean' ? ui.showClaude : true;
      var xOn = typeof ui.showCodex === 'boolean' ? ui.showCodex : true;
      ui.showAgents = Boolean(cOn || xOn);
    }

    ui.showClaude = Boolean(ui.showAgents && ui.agentQuotaHiddenProviders.indexOf('claude') < 0);
    ui.showCodex = Boolean(ui.showAgents && ui.agentQuotaHiddenProviders.indexOf('codex') < 0);

    var visible = MONITOR_VISIBILITY_KEYS.some(function (key) { return ui[key]; });
    if (!visible) ui.showPerformance = true;
    return ui;
  }

  function setUi(patch) {
    var rawPatch = patch || {};
    var nextUi = normalizeMonitorVisibility(assign({}, state.ui, rawPatch), rawPatch);
    state = assign({}, state, { ui: nextUi });
    persistUiPrefs();
    notify();
  }

  function expandedSessionIds(serverId) {
    var map = state.ui.expandedSessionIdsByServer || {};
    return map[serverId] || [];
  }

  function isSessionExpanded(serverId, sessionId) {
    return expandedSessionIds(serverId).indexOf(sessionId) >= 0;
  }

  function setSessionExpanded(serverId, sessionId, expanded) {
    if (!serverId || !sessionId) return;
    var current = expandedSessionIds(serverId);
    var next = current.filter(function (id) { return id !== sessionId; });
    if (expanded) next.push(sessionId);
    var byServer = assign({}, state.ui.expandedSessionIdsByServer);
    byServer[serverId] = next;
    setUi({ expandedSessionIdsByServer: byServer });
  }

  function toggleSessionExpanded(serverId, sessionId) {
    setSessionExpanded(serverId, sessionId, !isSessionExpanded(serverId, sessionId));
  }

  function isAutoExpandStageMode(mode) {
    return mode === 'tile' || mode === 'workplane';
  }

  function getWindowExpandOverride(serverId, windowId) {
    if (!serverId || !windowId) return null;
    var map = windowExpandOverrides[serverId];
    return (map && (map[windowId] === 'expanded' || map[windowId] === 'collapsed'))
      ? map[windowId]
      : null;
  }

  function isWindowExpanded(serverId, windowId, options) {
    if (!serverId || !windowId) return false;
    var override = getWindowExpandOverride(serverId, windowId);
    if (override === 'expanded') return true;
    if (override === 'collapsed') return false;
    var opts = options || {};
    return Boolean(opts.active && isAutoExpandStageMode(opts.stageMode));
  }

  function setWindowExpanded(serverId, windowId, expanded) {
    if (!serverId || !windowId) return;
    var nextVal = expanded === true ? 'expanded' : (expanded === false ? 'collapsed' : null);
    var map = windowExpandOverrides[serverId];
    var currentVal = map ? (map[windowId] || null) : null;
    if (currentVal === nextVal) return;
    if (nextVal === null) {
      if (map) {
        delete map[windowId];
        if (Object.keys(map).length === 0) delete windowExpandOverrides[serverId];
      }
    } else {
      if (!map) {
        map = Object.create(null);
        windowExpandOverrides[serverId] = map;
      }
      map[windowId] = nextVal;
    }
    notify({ kind: 'ui' });
  }

  function toggleWindowExpanded(serverId, windowId, options) {
    if (!serverId || !windowId) return;
    var opts = options || {};
    var currentlyExpanded = isWindowExpanded(serverId, windowId, opts);
    var autoExpand = Boolean(opts.active && isAutoExpandStageMode(opts.stageMode));
    var nextExpanded = !currentlyExpanded;
    if (nextExpanded === autoExpand) {
      setWindowExpanded(serverId, windowId, null);
    } else {
      setWindowExpanded(serverId, windowId, nextExpanded);
    }
  }

  /**
   * Coerces persisted preferences to their expected shape. A hand-edited or
   * half-written localStorage entry must not be able to break the layout.
   */
  function sanitizeUiPrefs(parsed) {
    var patch = {};
    if (!isPlainObject(parsed)) return patch;

    if (typeof parsed.sidebarCollapsed === 'boolean') {
      patch.sidebarCollapsed = parsed.sidebarCollapsed;
    }

    var width = Number(parsed.sidebarWidth);
    if (Number.isFinite(width)) {
      patch.sidebarWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
    }

    if (isPlainObject(parsed.expandedSessionIdsByServer)) {
      var expanded = {};
      Object.keys(parsed.expandedSessionIdsByServer).forEach(function (serverId) {
        var ids = parsed.expandedSessionIdsByServer[serverId];
        if (!Array.isArray(ids)) return;
        var clean = ids.filter(function (id) { return typeof id === 'string' && id !== ''; });
        if (clean.length > 0) expanded[serverId] = clean;
      });
      patch.expandedSessionIdsByServer = expanded;
    }

    if (isPlainObject(parsed.terminalModeByServer)) {
      var modes = {};
      Object.keys(parsed.terminalModeByServer).forEach(function (serverId) {
        var mode = parsed.terminalModeByServer[serverId];
        if (TERMINAL_MODES.indexOf(mode) >= 0) modes[serverId] = mode;
      });
      patch.terminalModeByServer = modes;
    }

    if (typeof parsed.lastStatusServerId === 'string' && parsed.lastStatusServerId !== '') {
      patch.lastStatusServerId = parsed.lastStatusServerId;
    }

    if (typeof parsed.lastStatusSection === 'string' && parsed.lastStatusSection !== '') {
      patch.lastStatusSection = parsed.lastStatusSection;
    }

    ['showPerformance', 'showAgents', 'showClaude', 'showCodex'].forEach(function (key) {
      if (typeof parsed[key] === 'boolean') patch[key] = parsed[key];
    });

    if (QUOTA_MODES.indexOf(parsed.agentQuotaMode) >= 0) {
      patch.agentQuotaMode = parsed.agentQuotaMode;
    }

    if (QUOTA_METRICS.indexOf(parsed.agentQuotaMetric) >= 0) {
      patch.agentQuotaMetric = parsed.agentQuotaMetric;
    }

    if (Array.isArray(parsed.agentQuotaHiddenProviders)) {
      patch.agentQuotaHiddenProviders = dedupeStrings(parsed.agentQuotaHiddenProviders);
    } else if (typeof parsed.showClaude === 'boolean' || typeof parsed.showCodex === 'boolean') {
      var migratedHidden = [];
      if (parsed.showClaude === false) migratedHidden.push('claude');
      if (parsed.showCodex === false) migratedHidden.push('codex');
      if (migratedHidden.length) patch.agentQuotaHiddenProviders = migratedHidden;
    }

    if (typeof patch.showAgents !== 'boolean'
      && (typeof patch.showClaude === 'boolean' || typeof patch.showCodex === 'boolean')) {
      patch.showAgents = (patch.showClaude !== false) || (patch.showCodex !== false);
    }

    return patch;
  }

  function loadUiPrefs() {
    var store = getLocalStorage();
    var raw = null;
    if (store) {
      try {
        raw = store.getItem(UI_PREFS_KEY);
      } catch (_e) {
        raw = null;
      }
    }
    var parsed = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch (_e) {
        parsed = null;
      }
    }
    var sanitized = sanitizeUiPrefs(parsed);
    state = assign({}, state, { ui: normalizeMonitorVisibility(assign({}, state.ui, sanitized), sanitized) });
    notify();
    return state.ui;
  }

  function beginRequest(kind, serverId) {
    var mapName = REQUEST_MAPS[kind];
    if (!mapName) return 0;
    tokenSeq += 1;
    var next = assign({}, state.requests[mapName]);
    next[serverId] = tokenSeq;
    var patch = {};
    patch[mapName] = next;
    patchRequests(patch);
    notify({ kind: 'request' });
    return tokenSeq;
  }

  function isCurrentRequest(kind, serverId, token) {
    var mapName = REQUEST_MAPS[kind];
    if (!mapName) return false;
    return state.requests[mapName][serverId] === token;
  }

  global.Store = {
    UI_PREFS_KEY: UI_PREFS_KEY,
    PERSISTED_UI_KEYS: PERSISTED_UI_KEYS,
    SIDEBAR_MIN_WIDTH: SIDEBAR_MIN_WIDTH,
    SIDEBAR_MAX_WIDTH: SIDEBAR_MAX_WIDTH,
    SIDEBAR_DEFAULT_WIDTH: SIDEBAR_DEFAULT_WIDTH,
    getState: getState,
    subscribe: subscribe,
    batch: batch,
    setRoute: setRoute,
    setServers: setServers,
    setHealth: setHealth,
    setWorkspace: setWorkspace,
    setMetrics: setMetrics,
    removeServer: removeServer,
    setUi: setUi,
    expandedSessionIds: expandedSessionIds,
    isSessionExpanded: isSessionExpanded,
    setSessionExpanded: setSessionExpanded,
    toggleSessionExpanded: toggleSessionExpanded,
    getWindowExpandOverride: getWindowExpandOverride,
    isWindowExpanded: isWindowExpanded,
    setWindowExpanded: setWindowExpanded,
    toggleWindowExpanded: toggleWindowExpanded,
    sanitizeUiPrefs: sanitizeUiPrefs,
    loadUiPrefs: loadUiPrefs,
    beginRequest: beginRequest,
    isCurrentRequest: isCurrentRequest,
  };
})(typeof window !== 'undefined' ? window : globalThis);
