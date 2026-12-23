/* global state */
var FilePreview = (function () {
  'use strict';

  function _activeServerId(source) {
    var origin = source || _currentSource;
    if (origin && typeof origin.serverId === 'string' && origin.serverId) return origin.serverId;
    var api = typeof window !== 'undefined' ? window.Api : null;
    if (api && typeof api.activeServerId === 'function') return api.activeServerId() || 'local';
    return 'local';
  }

  function _serverIdFromMachine(machine) {
    var m = typeof machine === 'string' ? /^\/n\/([^/?#]+)/.exec(machine) : null;
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
  }

  function _createHtmlPreviewSite(absPath, serverId, headers) {
    if (!absPath) return Promise.resolve(null);
    var payload = { path: absPath, serverId: serverId || 'local' };
    if (window.PanelPresentation && typeof window.PanelPresentation.getTheme === 'function') {
      try {
        payload.presentation = {
          theme: window.PanelPresentation.getTheme(null),
          parentOrigin: window.location.origin,
        };
      } catch (_) { /* ignore */ }
    }
    try {
      return fetch('/api/preview-sites', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: JSON.stringify(payload),
        cache: 'no-store',
      })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (res) {
          return res && res.success && res.data && res.data.url ? res.data : null;
        })
        .catch(function () { return null; });
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  /**
   * '' for the panel's own machine, '/n/:serverId' for another server: files
   * are always read on the machine whose pane printed the path.
   */
  function _machine(source) {
    var api = typeof window !== 'undefined' ? window.Api : null;
    if (!api || typeof api.nodeUrl !== 'function') return '';
    var origin = source || _currentSource;
    return api.nodeUrl(origin ? origin.serverId : api.activeServerId(), '');
  }

  var _overlay = null;
  var _modalReturnFocus = null;
  var _dockReturnFocus = null;
  var _maximized = false;
  var _currentFile = null;
  var _currentPaneId = null;
  var _currentSource = null;
  var _dirContext = null; // parent dir abs path, set when a file is opened from the dir browser
  var _placement = 'modal';
  var _placementButton = null;
  var _maximizeButton = null;
  var _sideResizeCleanup = null;
  var _dockOverlay = null;
  var _dockTabs = [];
  var _activeDockTabId = null;
  var _nextDockTabId = 1;
  var _mdOutlineSeq = 0;
  var _dockHidden = false;
  var _dockRestoreButton = null;
  var _currentOpenPath = null;
  var _refreshButton = null;
  var _actionMenu = null;
  var _shareDialogClose = null;
  var _autoRefreshTimer = null;
  var _refreshPromise = null;
  var _previewGeneration = 0;
  var _mermaidThemeGeneration = 0;
  var _previewReady = false;
  var _restorePromise = null;
  var _restoreContextKey = null;
  var _restoringDock = false;
  // A dock restored as hidden is built offstage: taking space even for a moment
  // would change the terminal's size twice, and each change can mean a new attach.
  var _restoringHidden = false;
  // openDocked builds its preview offstage and leaves the keyboard alone: the
  // person may be typing to the agent that wrote the document.
  var _quietOpen = false;
  // Plugins that add to a preview (e.g. agent-docs bar): fn({ modal, body, file, paneId, source }).
  var _decorators = [];
  var _persistenceSuspended = false;
  var _dockContextKey = null;
  var _dockContextGeneration = 0;
  var _dockRestoreCheckedKey = null;
  var AUTO_REFRESH_MS = 1500;
  var DOCK_STATE_PREFIX = 'tmux_file_preview_dock_v4:';
  var VIEW_DOCK_STATE_PREFIX = 'tmux_file_preview_view_dock_v1:';
  var LEGACY_DOCK_STATE_KEY = 'tmux_file_preview_dock_v1';
  var LEGACY_DOCK_WIDTH_KEY = 'tmux_file_preview_side_width';
  var DOCK_STATE_VERSION = 1;
  var MAX_PERSISTED_DOCK_TABS = 12;
  var MAX_PERSISTED_TAB_ORDER = 40;
  // Tool blocks (git, browser) share this dock's tab strip, width and hide
  // button. BlockHost owns their lifetime and declares them through `blockDock`;
  // a tab keeps `block` and `modal` (its frame), and no file state of its own.
  var _blockTabs = [];
  var _blockListener = null;
  var _blockWindowListener = null;
  var _blockOrderListener = null;
  // The order this window's tabs were saved in, until they are all back.
  var _savedTabOrder = null;
  var _draggedTabId = null;
  var TAB_DRAG_TYPE = 'application/x-anymux-tab';
  var _blockWindowsGoneListener = null;
  var _switchingDockContext = false;
  var _pendingBlockKey = null;
  var _sideSetWidth = null;
  var BLOCK_SIDE_WIDTH = 560;
  var BLOCK_WIDTH_KEY = 'anymux_block_side_width';
  var BLOCK_RATIO_KEY = 'anymux_block_side_ratio_v1';
  var _dockWidthRatio = 0;
  var PREFS_KEY = 'anymux_dock_prefs_v1';
  var MAX_PREFS_ENTRIES = 64;
  var _applyingRemote = false;
  var _workspaceRevisions = {};
  var _dockCache = new Map();
  var _skipParkNextSwitch = false;
  var _dockRestoreDeferred = false;
  var _bgCacheTrimTimer = null;
  var DOCK_CACHE_DESKTOP = { maxWindows: 8, maxWeight: 24, maxIframes: 2, ttlMs: 5 * 60 * 1000 };
  var DOCK_CACHE_CONSTRAINED = { maxWindows: 3, maxWeight: 10, maxIframes: 1, ttlMs: 3 * 60 * 1000 };

  function _syncDockOpenWidth(px) {
    var root = document.documentElement;
    if (root && root.style) {
      if (px && px > 0) root.style.setProperty('--fp-dock-open-width', Math.round(px) + 'px');
      else root.style.removeProperty('--fp-dock-open-width');
    }
    if (typeof window !== 'undefined' && typeof window.Event === 'function' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new window.Event('anymux-dock-layout'));
    }
  }
  // Arrivals not rendered yet. Keep them when a modal or another window owns
  // the preview, and merge them into that window's ordinary persisted dock.
  var _queuedDockDocuments = {};
  var _drainingDocuments = false;

  function _terminalContext() {
    var ui = window.Blocks && window.Blocks.ui;
    var context = ui && ui.currentContext ? ui.currentContext() : null;
    return context && context.onTerminal ? context : null;
  }

  function _sourceForPane(paneId) {
    var context = _terminalContext();
    return {
      serverId: context && context.serverId || (window.Api && window.Api.activeServerId ? window.Api.activeServerId() : 'local'),
      paneId: paneId || (context ? context.paneId : _currentPaneId),
    };
  }

  /**
   * Identifies one window's dock state.
   *
   * tmux IDs survive renames and moves, but restart their sequence with each
   * server process. Missing instance IDs allow an in-memory dock only (old Nodes).
   */
  function _makeDockContextKey(serverId, windowId, instanceId) {
    if (typeof serverId !== 'string' || !serverId) return null;
    if (typeof windowId !== 'string' || !windowId) return null;
    return serverId + '\u0000' + (typeof instanceId === 'string' ? instanceId : '') + '\u0000' + windowId;
  }

  function _dockStateStorageKey(contextKey) {
    if (!contextKey || !contextKey.split('\u0000')[1]) return null;
    return (contextKey.split('\u0000')[1] === 'local-view' ? VIEW_DOCK_STATE_PREFIX : DOCK_STATE_PREFIX) + encodeURIComponent(contextKey);
  }

  function _currentDockStateKey() {
    return _dockStateStorageKey(_dockContextKey);
  }

  function _loadPrefs(contextKey) {
    if (!contextKey) return null;
    if (window.DockSync && typeof window.DockSync.getLocalPrefs === 'function') {
      return window.DockSync.getLocalPrefs(contextKey);
    }
    try {
      var raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && parsed[contextKey] ? parsed[contextKey] : null;
    } catch (_) {
      return null;
    }
  }

  function _savePrefs(contextKey, patch) {
    if (!contextKey || !patch) return;
    if (window.DockSync && typeof window.DockSync.setLocalPrefs === 'function') {
      window.DockSync.setLocalPrefs(contextKey, patch);
      return;
    }
    try {
      var raw = window.localStorage.getItem(PREFS_KEY);
      var map = raw ? JSON.parse(raw) : {};
      if (!map || typeof map !== 'object' || Array.isArray(map)) map = {};
      var current = map[contextKey] && typeof map[contextKey] === 'object' ? map[contextKey] : {};
      map[contextKey] = Object.assign({}, current, patch, { updatedAt: Date.now() });
      var entries = Object.entries(map);
      if (entries.length > MAX_PREFS_ENTRIES) {
        entries.sort(function (a, b) {
          return Number((b[1] && b[1].updatedAt) || 0) - Number((a[1] && a[1].updatedAt) || 0);
        });
        var trimmed = {};
        entries.slice(0, MAX_PREFS_ENTRIES).forEach(function (pair) { trimmed[pair[0]] = pair[1]; });
        map = trimmed;
      }
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function _clearPrefs(contextKey) {
    if (!contextKey) return;
    if (window.DockSync && typeof window.DockSync.clearLocalPrefs === 'function') {
      window.DockSync.clearLocalPrefs(contextKey);
      return;
    }
    try {
      var raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      var map = JSON.parse(raw);
      if (!map || typeof map !== 'object' || !(contextKey in map)) return;
      delete map[contextKey];
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function _syncWindowOp(op, contextKeyOverride) {
    if (_applyingRemote || _persistenceSuspended || _restoringDock || _switchingDockContext) return;
    if (!window.DockSync || typeof window.DockSync.sendWindowOp !== 'function') return;
    if (window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote()) return;
    var ctx = contextKeyOverride || _dockContextKey;
    if (!ctx) return;
    var parts = ctx.split('\u0000');
    if (parts.length !== 3 || !parts[0] || !parts[1] || parts[1] === 'local-view' || !parts[2]) return;
    window.DockSync.sendWindowOp(parts[0], parts[1], parts[2], op);
  }

  function _clearPrefsForServer(serverId) {
    if (!serverId) return;
    try {
      var raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      var map = JSON.parse(raw);
      if (!map || typeof map !== 'object') return;
      var changed = false;
      Object.keys(map).forEach(function (ctx) {
        if (ctx.split('\u0000')[0] === serverId) {
          delete map[ctx];
          changed = true;
        }
      });
      if (changed) window.localStorage.setItem(PREFS_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function _clearPersistedDock(contextKey) {
    var key = contextKey ? _dockStateStorageKey(contextKey) : _currentDockStateKey();
    if (!key) return;
    try { window.localStorage.removeItem(key); } catch (_) {}
  }

  function _loadDockState(contextKey) {
    var key = contextKey ? _dockStateStorageKey(contextKey) : _currentDockStateKey();
    if (!key) return null;
    var raw;
    try { raw = window.localStorage.getItem(key); } catch (_) { return null; }
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== DOCK_STATE_VERSION || !Array.isArray(parsed.tabs)) {
        _clearPersistedDock(contextKey);
        return null;
      }
      var seen = {};
      var tabs = parsed.tabs.filter(function (tab) {
        if (!tab || typeof tab.path !== 'string' || tab.path.charAt(0) !== '/') return false;
        if (seen[tab.path]) return false;
        seen[tab.path] = true;
        return true;
      }).slice(0, MAX_PERSISTED_DOCK_TABS).map(function (tab) {
        var entry = {
          path: tab.path,
          paneId: typeof tab.paneId === 'string' && /^%\d+$/.test(tab.paneId) ? tab.paneId : null,
          source: tab.source && typeof tab.source.serverId === 'string' ? tab.source : null,
          unread: tab.unread === true,
          automatic: tab.automatic === true,
          fragment: typeof tab.fragment === 'string' ? tab.fragment : null,
        };
        var scroll = _deserializeScrollState(tab.scroll);
        if (scroll) entry.scroll = scroll;
        return entry;
      });
      if (tabs.length === 0) {
        _clearPersistedDock(contextKey);
        return null;
      }
      var width = Number(parsed.width);
      var ratio = Number(parsed.ratio);
      var ratioForWidth = Number(parsed.ratioForWidth);
      var loaded = {
        tabs: tabs,
        activePath: typeof parsed.activePath === 'string' ? parsed.activePath : tabs[0].path,
        hidden: parsed.hidden === true,
        width: isFinite(width) && width > 0 ? width : 0,
        ratio: isFinite(ratio) && ratio > 0 && ratio <= 0.7 ? ratio : 0,
        ratioForWidth: isFinite(ratioForWidth) && ratioForWidth > 0 ? ratioForWidth : 0,
      };
      if (typeof parsed.activeBlock === 'string') loaded.activeBlock = parsed.activeBlock;
      if (Array.isArray(parsed.order)) {
        loaded.order = parsed.order.filter(function (key) { return typeof key === 'string'; }).slice(0, MAX_PERSISTED_TAB_ORDER);
      }
      return loaded;
    } catch (_) {
      _clearPersistedDock(contextKey);
      return null;
    }
  }

  function _persistDockState(widthOverride, ratioOverride) {
    var key = _currentDockStateKey();
    if (_persistenceSuspended || !key) return;
    if (_dockContextKey) _dockRestoreCheckedKey = null;
    if (_dockTabs.length === 0 && !(_queuedDockDocuments[_dockContextKey] || []).length) {
      if (_dockRestoreDeferred || !_canDockRight()) return;
      _clearPersistedDock();
      _clearPrefs(_dockContextKey);
      return;
    }
    var active = _activeDockTab();
    var bounds = _sideWidthBounds();
    var width = Number(widthOverride) || 0;
    if (!width && _dockOverlay) {
      width = parseFloat(_dockOverlay.style.flexBasis)
        || (_dockOverlay.isConnected ? _dockOverlay.getBoundingClientRect().width : 0);
    }
    var ratio = Number(ratioOverride);
    if (!isFinite(ratio) || ratio <= 0 || ratio > 0.7) {
      if (Number(widthOverride) > 0 && bounds.available > 0) {
        ratio = _ratioFromWidth(widthOverride, bounds.available);
      } else if (_dockWidthRatio > 0 && _dockWidthRatio <= 0.7) {
        ratio = _dockWidthRatio;
      } else {
        ratio = width > 0 && bounds.available > 0 ? _ratioFromWidth(width, bounds.available) : 0;
      }
    }
    if (ratio > 0 && ratio <= 0.7) _dockWidthRatio = ratio;
    var state = {
      version: DOCK_STATE_VERSION,
      tabs: _fileTabs().slice(0, MAX_PERSISTED_DOCK_TABS).map(function (tab) {
        var saved = { path: tab.path, paneId: tab.paneId || null };
        if (tab.unread) saved.unread = true;
        if (tab.automatic) saved.automatic = true;
        if (tab.fragment) saved.fragment = tab.fragment;
        var scrollSrc = (active === tab && _placement === 'side' && tab.modal)
          ? (_capturePreviewScroll(tab.modal.querySelector('.fp-body')) || tab.scrollState)
          : tab.scrollState;
        var serializedScroll = _serializeScrollState(scrollSrc);
        if (serializedScroll) saved.scroll = serializedScroll;
        if (tab.source && (_dockContextKey.split('\u0000')[1] === 'local-view'
          || tab.source.serverId !== _dockContextKey.split('\u0000')[0])) saved.source = tab.source;
        return saved;
      }).filter(function (tab) { return typeof tab.path === 'string' && tab.path.charAt(0) === '/'; }),
      activePath: active && !active.block ? active.path : null,
      hidden: _dockHidden,
      width: width > 0 ? Math.round(width) : 0,
    };
    if (ratio > 0 && ratio <= 0.7) {
      state.ratio = Math.round(ratio * 1000000) / 1000000;
      if (state.width > 0) state.ratioForWidth = state.width;
    }
    if (active && active.block) state.activeBlock = active.block.persistKey;
    // Files and blocks in the order they are shown, which the user may have dragged.
    state.order = _dockTabs.map(_tabOrderKey).slice(0, MAX_PERSISTED_TAB_ORDER);
    _savedTabOrder = state.order;
    _mergeDocumentArrivals(state, _queuedDockDocuments[_dockContextKey] || []);
    if (state.tabs.length === 0) {
      _clearPersistedDock();
      _savePrefs(_dockContextKey, {
        hidden: _dockHidden,
        width: state.width,
        ratio: state.ratio || 0,
        order: state.order,
        activeBlock: state.activeBlock || null,
      });
      return;
    }
    _savePrefs(_dockContextKey, {
      hidden: _dockHidden,
      width: state.width,
      ratio: state.ratio || 0,
    });
    try { window.localStorage.setItem(key, JSON.stringify(state)); } catch (_) {}
  }

  /** Only a complete, successful snapshot can prove a window has gone away. */
  function reconcileWorkspace(serverId, workspace) {
    if (!serverId || !workspace || workspace.provider !== 'tmux' || workspace.complete !== true
      || !Array.isArray(workspace.sessions)
      || workspace.sessions.some(function (session) {
        return !session || session.windowsComplete === false || !Array.isArray(session.windows)
          || typeof session.windowCount === 'number' && session.windows.length !== session.windowCount
          || session.windows.some(function (win) { return !win || typeof win.id !== 'string' || win.panesComplete === false; });
      })
      || !(typeof workspace.instanceId === 'string' && workspace.instanceId
        || workspace.instanceId === null && workspace.sessions.length === 0)) return;
    var revisionKey = serverId + '\u0000' + workspace.instanceId;
    if (typeof workspace.revision === 'number' && workspace.revision < _workspaceRevisions[revisionKey]) return;
    var live = new Set();
    workspace.sessions.forEach(function (session) {
      session.windows.forEach(function (win) {
        live.add(_makeDockContextKey(serverId, win.id, workspace.instanceId));
      });
    });
    // A native client's verified window is newer evidence than a delayed tree.
    // Pending focus may retain that identity too; absence is not a deletion.
    var focused = _terminalContext();
    if (focused && focused.serverId === serverId && focused.windowId
      && (focused.instanceId && focused.instanceId !== workspace.instanceId
        || !live.has(_makeDockContextKey(serverId, focused.windowId, focused.instanceId)))) return;
    if (typeof workspace.revision === 'number') _workspaceRevisions[revisionKey] = workspace.revision;
    Object.keys(_queuedDockDocuments).forEach(function (context) {
      if (context.split('\u0000')[0] === serverId && !live.has(context)) delete _queuedDockDocuments[context];
    });
    Array.from(_dockCache.keys()).forEach(function (context) {
      if (context.split('\u0000')[0] === serverId && context.split('\u0000')[1] !== 'local-view' && !live.has(context)) {
        _evictParkedDock(context);
      }
    });
    if (_dockContextKey) {
      var current = _dockContextKey.split('\u0000');
      if (current[0] === serverId && current[1] !== 'local-view' && !live.has(_dockContextKey)) {
        // Invalidate pending restores before deleting; switching must not save
        // the removed window back into localStorage later.
        var replacement = _makeDockContextKey(serverId, current[2], workspace.instanceId);
        var prevSkip = _skipParkNextSwitch;
        _skipParkNextSwitch = true;
        try {
          switchDockContext(serverId, live.has(replacement) ? current[2] : null, workspace.instanceId);
        } finally {
          _skipParkNextSwitch = prevSkip;
        }
      }
    }
    try {
      var storage = window.localStorage;
      for (var i = storage.length - 1; i >= 0; i--) {
        var key = storage.key(i);
        if (key === LEGACY_DOCK_STATE_KEY || key === LEGACY_DOCK_WIDTH_KEY
          || key.indexOf('tmux_file_preview_dock_v2:') === 0) {
          storage.removeItem(key);
          continue;
        }
        var prefix = key.indexOf(DOCK_STATE_PREFIX) === 0 ? DOCK_STATE_PREFIX
          : key.indexOf('tmux_file_preview_dock_v3:') === 0 ? 'tmux_file_preview_dock_v3:' : null;
        if (!prefix) continue;
        var context;
        try { context = decodeURIComponent(key.slice(prefix.length)); } catch (_) { continue; }
        if (context.split('\u0000')[0] === serverId && (prefix !== DOCK_STATE_PREFIX || !live.has(context))) {
          storage.removeItem(key);
        }
      }
    } catch (_) { /* storage may be unavailable */ }
    if (_blockWindowsGoneListener) _blockWindowsGoneListener(serverId, function (context) { return context.split('\u0000')[1] === 'local-view' || live.has(context); });
  }

  /** A successful DELETE is enough evidence even if the next tree fetch fails. */
  function forgetWindow(serverId, windowId, instanceId) {
    var context = _makeDockContextKey(serverId, windowId, instanceId);
    if (!context) return;
    delete _queuedDockDocuments[context];
    _evictParkedDock(context);
    if (context === _dockContextKey) {
      var prevSkip = _skipParkNextSwitch;
      _skipParkNextSwitch = true;
      try {
        switchDockContext(null, null);
      } finally {
        _skipParkNextSwitch = prevSkip;
      }
    }
    var key = _dockStateStorageKey(context);
    try {
      if (key) window.localStorage.removeItem(key);
      window.localStorage.removeItem('tmux_file_preview_dock_v3:' + encodeURIComponent(serverId + '\u0000' + windowId));
    } catch (_) { /* storage may be unavailable */ }
    if (_blockWindowsGoneListener) _blockWindowsGoneListener(serverId, function (other) { return other !== context; });
  }

  function _dockLayout() {
    return document.querySelector('.ms-app.mode-terminal .ms-main');
  }

  function _isMobileReader() {
    if (window.MobileUI && typeof window.MobileUI.isMobile === 'function') return window.MobileUI.isMobile();
    return window.innerWidth < 768 || !!(window.matchMedia
      && window.matchMedia('(pointer: coarse) and (max-height: 560px) and (max-width: 1023px)').matches);
  }

  function _canDockRight() {
    var bounds = _sideWidthBounds();
    return !_isMobileReader() && window.innerWidth >= 900
      && !!_dockContextKey
      && !!_dockLayout()
      && !!document.querySelector('.terminal-view, .wb-stage, #ms-workbench-host')
      && bounds.max >= bounds.min;
  }

  function _sideWidthBounds() {
    var layout = _dockLayout();
    var layoutWidth = layout ? layout.getBoundingClientRect().width : 0;
    if (!layoutWidth) layoutWidth = window.innerWidth || 0;

    // .ms-main is the column beside the shell's sidebar: all of it is shared.
    var available = Math.max(0, layoutWidth);
    var min = 320;
    // Dragging left may use 70% of the shared workstage, including restored
    // widths. Keep the file in a modal when the 320px minimum cannot fit.
    var max = Math.min(820, Math.floor(available * 0.7));
    var preferred = Math.min(max, 360);
    return { available: available, min: min, max: max, preferred: Math.min(preferred, max) };
  }

  function _ratioFromWidth(width, available) {
    if (!available || available <= 0 || !width || width <= 0) return 0;
    var raw = Math.min(0.7, Math.max(0.05, width / available));
    return Math.round(raw * 1000000) / 1000000;
  }

  function _clampSideWidth(width) {
    var bounds = _sideWidthBounds();
    var candidate = width || bounds.preferred;
    return Math.max(bounds.min, Math.min(bounds.max, candidate));
  }

  function _cleanupSideResize() {
    if (_sideResizeCleanup) {
      _sideResizeCleanup();
      _sideResizeCleanup = null;
    }
  }

  function _installSideResize() {
    _cleanupSideResize();
    if (!_overlay || _placement !== 'side') return;
    var sideOverlay = _overlay;
    var grip = document.createElement('div');
    grip.className = 'fp-side-resizer';
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-label', '\u8C03\u6574\u53F3\u4FA7\u9884\u89C8\u5BBD\u5EA6');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.tabIndex = 0;
    grip.title = '拖拽调整宽度（方向键，双击重置）';
    sideOverlay.insertBefore(grip, sideOverlay.firstChild);

    var startX = 0, startWidth = 0;
    var dragBounds = null;
    var pendingClientX = null;
    var dragRaf = null;
    var lastObservedAvail = -1;
    var lastObservedWinW = -1;
    var lastAppliedWidth = -1;

    function rememberBlockWidth(width, ratio) {
      var active = _activeDockTab();
      if (!active || !active.block) return;
      try {
        window.localStorage.setItem(BLOCK_WIDTH_KEY, String(Math.round(width)));
        if (ratio > 0 && ratio <= 0.7) {
          window.localStorage.setItem(BLOCK_RATIO_KEY, String(ratio));
        }
      } catch (_) {}
    }
    function setWidth(width, cachedBounds) {
      var bounds = cachedBounds || _sideWidthBounds();
      var candidate = width || bounds.preferred;
      var next = Math.round(Math.max(bounds.min, Math.min(bounds.max, candidate)));
      sideOverlay.style.flexBasis = next + 'px';
      sideOverlay.style.width = next + 'px';
      if (sideOverlay === _dockOverlay && !sideOverlay.classList.contains('fp-side-maximized')) {
        _syncDockOpenWidth(next);
      }
      sideOverlay.style.setProperty('--fp-side-max-width', bounds.max + 'px');
      grip.setAttribute('aria-valuemin', String(bounds.min));
      grip.setAttribute('aria-valuemax', String(bounds.max));
      grip.setAttribute('aria-valuenow', String(next));
      grip.setAttribute('aria-valuetext', next + ' 像素');
      lastAppliedWidth = next;
      return next;
    }
    function cancelDragRaf() {
      if (dragRaf != null && window.cancelAnimationFrame) {
        window.cancelAnimationFrame(dragRaf);
      }
      dragRaf = null;
    }
    function flushDrag() {
      dragRaf = null;
      if (pendingClientX == null) return;
      var cx = pendingClientX;
      pendingClientX = null;
      setWidth(startWidth + startX - cx, dragBounds);
    }
    function onMove(e) {
      pendingClientX = e.clientX;
      if (dragRaf != null) return;
      if (window.requestAnimationFrame) {
        dragRaf = window.requestAnimationFrame(flushDrag);
      } else {
        flushDrag();
      }
    }
    function onKeydown(e) {
      var bounds = _sideWidthBounds();
      var width = parseFloat(sideOverlay.style.width) || sideOverlay.getBoundingClientRect().width;
      var step = e.shiftKey ? 50 : 20;
      if (e.key === 'ArrowLeft') width += step;
      else if (e.key === 'ArrowRight') width -= step;
      else if (e.key === 'Home') width = bounds.min;
      else if (e.key === 'End') width = bounds.max;
      else return;
      e.preventDefault();
      e.stopPropagation();
      var next = setWidth(width, bounds);
      _dockWidthRatio = _ratioFromWidth(next, bounds.available);
      rememberBlockWidth(next, _dockWidthRatio);
      _persistDockState(next, _dockWidthRatio);
    }
    var initialBounds = _sideWidthBounds();
    lastObservedAvail = initialBounds.available;
    lastObservedWinW = window.innerWidth || 0;
    setWidth(parseFloat(sideOverlay.style.width) || 0, initialBounds);
    _sideSetWidth = setWidth;
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      cancelDragRaf();
      if (pendingClientX != null) {
        setWidth(startWidth + startX - pendingClientX, dragBounds);
        pendingClientX = null;
      }
      document.body.classList.remove('fp-side-resizing');
      var bounds = dragBounds || _sideWidthBounds();
      dragBounds = null;
      var width = Math.round(parseFloat(sideOverlay.style.width) || sideOverlay.getBoundingClientRect().width);
      _dockWidthRatio = _ratioFromWidth(width, bounds.available);
      rememberBlockWidth(width, _dockWidthRatio);
      _persistDockState(width, _dockWidthRatio);
    }
    function onDown(e) {
      if (e.button !== 0) return;
      e.preventDefault();
      startX = e.clientX;
      dragBounds = _sideWidthBounds();
      startWidth = sideOverlay.getBoundingClientRect().width;
      pendingClientX = null;
      cancelDragRaf();
      document.body.classList.add('fp-side-resizing');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    }
    function onDblClick(e) {
      e.preventDefault();
      var bounds = _sideWidthBounds();
      var defaultWidth = _fileTabs().length === 0 ? BLOCK_SIDE_WIDTH : bounds.preferred;
      var next = setWidth(defaultWidth, bounds);
      _dockWidthRatio = _ratioFromWidth(next, bounds.available);
      rememberBlockWidth(next, _dockWidthRatio);
      _persistDockState(next, _dockWidthRatio);
    }
    grip.addEventListener('pointerdown', onDown);
    grip.addEventListener('keydown', onKeydown);
    grip.addEventListener('dblclick', onDblClick);
    var onGripContext = function (e) {
      if (!window.ContextMenu) return;
      e.preventDefault();
      e.stopPropagation();
      var maximized = sideOverlay.classList.contains('fp-side-maximized');
      window.ContextMenu.open({
        x: e.clientX,
        y: e.clientY,
        label: '右侧栏分栏操作',
        items: [
          { id: 'reset-width', label: '重置宽度 (420px)', action: function () {
            var bounds = _sideWidthBounds();
            var next = setWidth(420, bounds);
            _dockWidthRatio = _ratioFromWidth(next, bounds.available);
            rememberBlockWidth(next, _dockWidthRatio);
            _persistDockState(next, _dockWidthRatio);
          } },
          { id: 'toggle-max', label: maximized ? '还原右侧栏' : '最大化右侧栏', action: function () {
            _toggleDockMaximize();
          } },
          { separator: true },
          { id: 'hide-dock', label: '隐藏右侧栏', action: function () { _hideDock(); } },
        ],
      });
    };
    grip.addEventListener('contextmenu', onGripContext);

    var layoutObserver = null;
    var observedMainLayout = false;
    function applyLayoutResize(fromObserver) {
      if (!sideOverlay.isConnected) return;
      var bounds = _sideWidthBounds();
      var winW = window.innerWidth || 0;
      if ((fromObserver || observedMainLayout)
        && bounds.available === lastObservedAvail
        && winW === lastObservedWinW) {
        return;
      }
      lastObservedAvail = bounds.available;
      lastObservedWinW = winW;
      if (_isMobileReader() || winW < 900 || !_dockContextKey || !_dockLayout()
        || !document.querySelector('.terminal-view, .wb-stage, #ms-workbench-host')
        || bounds.max < bounds.min) {
        _hideDock();
        return;
      }
      var current = parseFloat(sideOverlay.style.flexBasis) || sideOverlay.getBoundingClientRect().width;
      var target = _dockWidthRatio > 0 && bounds.available > 0
        ? Math.round(bounds.available * _dockWidthRatio)
        : current;
      var clamped = Math.round(Math.max(bounds.min, Math.min(bounds.max, target || bounds.preferred)));
      if (clamped === lastAppliedWidth
        && parseFloat(sideOverlay.style.width) === clamped
        && sideOverlay.style.getPropertyValue('--fp-side-max-width') === (bounds.max + 'px')) {
        return;
      }
      setWidth(target, bounds);
    }
    function onWindowResize() { applyLayoutResize(false); }
    function onObservedResize() { applyLayoutResize(true); }
    window.addEventListener('resize', onWindowResize);
    if (typeof ResizeObserver !== 'undefined') {
      layoutObserver = new ResizeObserver(onObservedResize);
      var mainLayout = _dockLayout();
      if (mainLayout) {
        layoutObserver.observe(mainLayout);
        observedMainLayout = true;
      }
    }
    _sideResizeCleanup = function () {
      _sideSetWidth = null;
      cancelDragRaf();
      dragBounds = null;
      pendingClientX = null;
      grip.removeEventListener('pointerdown', onDown);
      grip.removeEventListener('keydown', onKeydown);
      grip.removeEventListener('dblclick', onDblClick);
      grip.removeEventListener('contextmenu', onGripContext);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('resize', onWindowResize);
      if (layoutObserver) layoutObserver.disconnect();
      document.body.classList.remove('fp-side-resizing');
      if (grip.parentNode) grip.parentNode.removeChild(grip);
    };
  }

  function _syncPlacementButton() {
    if (!_placementButton) return;
    var side = _placement === 'side';
    _setSvgIcon(_placementButton, side
      ? '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/><path d="m18 9-3 3 3 3"/>'
      : '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/><path d="m10 9 3 3-3 3"/>');
    _placementButton.setAttribute('aria-label', side ? '\u9690\u85CF\u53F3\u4FA7\u9884\u89C8' : '\u5728\u53F3\u4FA7\u5206\u680F\u6253\u5F00');
    _placementButton.setAttribute('aria-pressed', side ? 'true' : 'false');
    _placementButton.classList.toggle('is-active', side);
    _placementButton.title = side ? '\u9690\u85CF\u53F3\u4FA7\u9884\u89C8' : '\u5728\u53F3\u4FA7\u5206\u680F\u6253\u5F00';
  }

  function _syncMaximizeButton() {
    if (!_maximizeButton) return;
    _setSvgIcon(_maximizeButton, _maximized
      ? '<path d="M8 3v5H3"/><path d="M16 3v5h5"/><path d="M8 21v-5H3"/><path d="M16 21v-5h5"/>'
      : '<path d="M8 3H3v5"/><path d="M16 3h5v5"/><path d="M8 21H3v-5"/><path d="M16 21h5v-5"/>');
    _maximizeButton.setAttribute('aria-label', _maximized ? '恢复预览' : '最大化预览');
    _maximizeButton.setAttribute('aria-pressed', _maximized ? 'true' : 'false');
    _maximizeButton.classList.toggle('is-active', _maximized);
    _maximizeButton.title = _maximized ? '\u6062\u590D\u9884\u89C8' : '\u6700\u5927\u5316\u9884\u89C8';
  }

  function _stopAutoRefresh() {
    if (_autoRefreshTimer != null) {
      window.clearTimeout(_autoRefreshTimer);
      _autoRefreshTimer = null;
    }
  }

  function _canAutoRefresh() {
    return !document.hidden
      && !_dockHidden
      && _previewReady
      && !!(_overlay && _overlay.isConnected)
      && !(_overlay.querySelector('[data-fp-hold-refresh]'))
      && !!(_currentFile && _currentFile.absPath);
  }

  function _syncAutoRefresh() {
    _stopAutoRefresh();
    if (!_canAutoRefresh()) return;
    _autoRefreshTimer = window.setTimeout(function () {
      _autoRefreshTimer = null;
      _refreshCurrent(false).finally(_syncAutoRefresh);
    }, AUTO_REFRESH_MS);
  }

  function _setRefreshBusy(button, body, busy) {
    if (button) {
      button.classList.toggle('is-refreshing', busy);
      button.setAttribute('aria-busy', busy ? 'true' : 'false');
    }
    if (body) body.classList.toggle('fp-refreshing', busy);
  }

  function _clearRefreshError(button) {
    if (!button) return;
    button.classList.remove('has-error');
    button.title = '\u5237\u65B0\u9884\u89C8\uFF08\u6BCF 1.5 \u79D2\u81EA\u52A8\u68C0\u67E5\uFF09';
  }

  function _capturePreviewScroll(body) {
    if (!body) return null;
    var selectors = [
      '.fp-md-wrap', '.fp-code-wrap', '.fp-code-wrap pre > code',
      '.fp-image-wrap', '.fp-xlsx-wrap', '.fp-dir-wrap', '.fp-dir-list',
      '.fp-html-source', '.fp-svg-source', '.blk-db-stage',
    ];
    var state = [{ selector: null, top: body.scrollTop, left: body.scrollLeft }];
    var seen = new Set();
    seen.add(body);
    selectors.forEach(function (selector) {
      var el = body.querySelector(selector);
      if (el && !seen.has(el)) {
        seen.add(el);
        state.push({ selector: selector, top: el.scrollTop, left: el.scrollLeft, codeOffset: el.__fpCodeOffset });
      }
    });
    return state;
  }

  function _serializeScrollState(state) {
    if (!Array.isArray(state) || !state.length) return null;
    var out = [];
    for (var i = 0; i < state.length && out.length < 4; i++) {
      var item = state[i];
      if (!item) continue;
      var top = Math.max(0, Math.round(Number(item.top) || 0));
      var left = Math.max(0, Math.round(Number(item.left) || 0));
      var offset = item.codeOffset != null && isFinite(Number(item.codeOffset)) ? Number(item.codeOffset) : null;
      if (top === 0 && left === 0 && offset === null) continue;
      var rec = { s: item.selector || null, t: top, l: left };
      if (offset !== null) rec.o = offset;
      out.push(rec);
    }
    return out.length ? out : null;
  }

  function _deserializeScrollState(raw) {
    if (!Array.isArray(raw) || !raw.length) return null;
    var out = [];
    for (var i = 0; i < raw.length && out.length < 4; i++) {
      var item = raw[i];
      if (!item || typeof item !== 'object') continue;
      var sel = item.s == null ? null : (typeof item.s === 'string' && item.s.length <= 64 ? item.s : undefined);
      if (sel === undefined) continue;
      var top = Math.max(0, Math.round(Number(item.t != null ? item.t : item.top) || 0));
      var left = Math.max(0, Math.round(Number(item.l != null ? item.l : item.left) || 0));
      var rawOff = item.o != null ? item.o : item.codeOffset;
      var offset = rawOff != null && isFinite(Number(rawOff)) ? Number(rawOff) : null;
      if (top === 0 && left === 0 && offset === null) continue;
      out.push({ selector: sel, top: top, left: left, codeOffset: offset });
    }
    return out.length ? out : null;
  }

  function _restorePreviewScroll(body, state) {
    if (!body || !Array.isArray(state) || !state.length) return;
    function apply() {
      if (!body || !body.isConnected) return;
      state.forEach(function (item) {
        var el = item.selector ? body.querySelector(item.selector) : body;
        if (!el) return;
        if (typeof el.__fpHydrateAroundScroll === 'function') el.__fpHydrateAroundScroll(item.top);
        if (item.codeOffset != null && el.__fpRestoreCodeOffset) el.__fpRestoreCodeOffset(item.codeOffset);
        el.scrollTop = item.top;
        el.scrollLeft = item.left;
      });
    }
    apply();
    if (window.requestAnimationFrame) window.requestAnimationFrame(apply);
  }

  var BLOCK_SCROLL_SELECTOR = [
    '.git-list', '.git-diff-scroll', '.git-log', '.git-log-detail',
    '.git-state', '.git-stash-list', '.git-conflict-view', '.git-conflict-code',
    '.git-branches-body', '.git-preview', '.git-bar', '.git-lane-headers',
    '.blk-diff-filebody', '.blk-hunk-lines', '.blk-menu-list', '.blk-picker-body',
    '.blk-db-stage', '.blk-db-structure', '.blk-db-side', '.blk-grid-wrap',
    '.blk-lanes', '.blk-cards', '.blk-cell-src', '.blk-out-text',
    '.browser-bar', '.browser-stage', '.browser-start',
    '.fp-embedded-body', '.fp-md-wrap', '.fp-code-wrap', '.fp-xlsx-panes',
    '.fp-dir-list', '.fp-html-source', '.fp-svg-source',
    '[data-fp-scrollable]',
  ].join(', ');

  function _captureBlockScroll(frame) {
    if (!frame || !frame.isConnected) return;
    var list = [];
    if (frame.scrollTop > 0 || frame.scrollLeft > 0) {
      list.push([frame, frame.scrollTop, frame.scrollLeft]);
    }
    var nodes = frame.querySelectorAll(BLOCK_SCROLL_SELECTOR);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.scrollTop > 0 || node.scrollLeft > 0) {
        list.push([node, node.scrollTop, node.scrollLeft]);
      }
    }
    if (list.length) frame.__fpBlockScroll = list;
    else delete frame.__fpBlockScroll;
  }

  function _restoreBlockScroll(frame) {
    if (!frame || !Array.isArray(frame.__fpBlockScroll) || !frame.__fpBlockScroll.length) return;
    var snap = frame.__fpBlockScroll;
    function apply() {
      if (!frame.isConnected) return;
      for (var i = 0; i < snap.length; i++) {
        var entry = snap[i];
        if (entry[0] && entry[0].isConnected && frame.contains(entry[0])) {
          entry[0].scrollTop = entry[1];
          entry[0].scrollLeft = entry[2];
        }
      }
    }
    apply();
    if (window.requestAnimationFrame) window.requestAnimationFrame(apply);
  }

  function _isPreviewRequestCurrent(requestId, body, expectedFile, expectedPath) {
    return requestId === _previewGeneration
      && !!(body && body.isConnected)
      && (!expectedFile || _currentFile === expectedFile)
      && (!expectedPath || (_currentFile && _currentFile.absPath === expectedPath));
  }

  function _replacePreviewBody(body, renderedBody) {
    _pauseVideos(body);
    _disposePreview(body);
    body.innerHTML = '';
    while (renderedBody.firstChild) body.appendChild(renderedBody.firstChild);
    var mdWrap = body.querySelector('.fp-md-wrap');
    if (mdWrap && typeof mdWrap.__fpActivateMarkdown === 'function') mdWrap.__fpActivateMarkdown();
  }

  function _setPreviewTitle(path) {
    if (!_overlay) return;
    var titleEl = _overlay.querySelector('.fp-title');
    if (!titleEl) return;
    var parent = path.replace(/\/[^/]+\/?$/, '') || '/';
    var mobile = _isMobileReader();
    titleEl.textContent = mobile ? (path.split('/').filter(Boolean).pop() || '/')
      : (_placement === 'side' && !(_currentFile && _currentFile.isDirectory) ? parent : path);
    titleEl.setAttribute('data-parent', parent);
    titleEl.setAttribute('aria-label', path);
    titleEl.title = path;
    var back = _overlay.querySelector('.fp-btn-back');
    if (back) {
      var label = mobile && (!_dirContext || (_currentFile && _currentFile.isDirectory))
        ? '返回工作区' : '返回上级目录';
      back.setAttribute('aria-label', label);
      back.title = label;
    }
  }

  function _refreshCurrent(force) {
    if (_refreshPromise) return _refreshPromise;
    if (!_overlay || !_overlay.isConnected || !_currentFile || !_currentFile.absPath) {
      return Promise.resolve(false);
    }

    var fileAtStart = _currentFile;
    var pathAtStart = fileAtStart.absPath;
    var noticeSnapshot = _previewNotices(pathAtStart);
    var requestId = _previewGeneration;
    var body = _overlay.querySelector('.fp-body');
    if (!body) return Promise.resolve(false);
    // An open editor or board owns the body until it saves or closes.
    if (!force && body.querySelector('[data-fp-hold-refresh]')) return Promise.resolve(false);
    if (!force && window.AnymuxMarkdownReview && typeof window.AnymuxMarkdownReview.shouldDeferRefresh === 'function') {
      if (window.AnymuxMarkdownReview.shouldDeferRefresh(body, function () { _refreshCurrent(false); })) {
        return Promise.resolve(false);
      }
    }
    var button = _refreshButton;
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var qs = '?path=' + encodeURIComponent(fileAtStart.absPath);
    if (_currentPaneId) qs += '&paneId=' + encodeURIComponent(_currentPaneId);

    _clearRefreshError(button);
    _setRefreshBusy(button, body, true);
    _refreshPromise = fetch(_machine() + '/api/files/info' + qs, {
      headers: headers, cache: 'no-store',
    })
      .then(function (r) {
        if (!_isPreviewRequestCurrent(requestId, body, fileAtStart, pathAtStart)) return null;
        if (r.status === 401) {
          if (!_previewReady) throw new Error('登录已失效，请重新登录后重试');
          close(); return null;
        }
        return r.json();
      })
      .then(function (res) {
        if (!res) return false;
        if (!res.success) throw new Error(res.error || '\u5237\u65B0\u5931\u8D25');
        if (!_isPreviewRequestCurrent(requestId, body, fileAtStart, pathAtStart)) return false;
        var info = res.data;
        var changed = force
          || fileAtStart.isDirectory
          || !!info.isDirectory !== !!fileAtStart.isDirectory
          || Number(info.mtimeMs || 0) !== Number(fileAtStart.mtimeMs || 0)
          || Number(info.size || 0) !== Number(fileAtStart.size || 0);
        if (!changed) {
          fileAtStart.noticeSnapshot = noticeSnapshot;
          _acknowledgeFilePreview();
          return false;
        }
        return Promise.resolve(_renderResolvedPreview(body, info, null, {
          reuseCurrent: true,
          force: !!force,
          requestId: requestId,
          expectedFile: fileAtStart,
          expectedPath: pathAtStart,
          noticeSnapshot: noticeSnapshot,
        })).then(function (didUpdate) {
          if (!_isPreviewRequestCurrent(requestId, body, fileAtStart, pathAtStart)) return false;
          if (didUpdate === false) {
            fileAtStart.noticeSnapshot = noticeSnapshot;
            _acknowledgeFilePreview();
            return false;
          }
          _saveActiveDockTab();
          _acknowledgeFilePreview();
          return true;
        });
      })
      .catch(function (err) {
        if (_isPreviewRequestCurrent(requestId, body, fileAtStart, pathAtStart) && button) {
          button.classList.add('has-error');
          button.title = '\u5237\u65B0\u5931\u8D25\uFF1A' + _errorMessage(err);
        }
        return false;
      })
      .finally(function () {
        _setRefreshBusy(button, body, false);
        _refreshPromise = null;
      });
    return _refreshPromise;
  }

  function _tabTitle(tab) {
    if (tab.block) return tab.block.title;
    var path = tab.path || '';
    return path.split('/').filter(Boolean).pop() || path || '预览';
  }

  // What a file is, by name, for its tab's icon. What the server said wins (see _tabKind).
  var TAB_KIND_BY_NAME = [
    [/\.(md|markdown|mdx)$/i, 'markdown'],
    [/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|heic)$/i, 'image'],
    [/\.(mp4|webm|mov|m4v|ogv|mkv)$/i, 'video'],
    [/\.pdf$/i, 'document'],
    [/\.(csv|tsv|xlsx|xls)$/i, 'table'],
    [/\.(sqlite3?|db)$/i, 'database'],
    [/\.ipynb$/i, 'notebook'],
    [/\.(zip|tar|tgz|gz|bz2|xz|7z|rar|jar)$/i, 'archive'],
    [/\.(html?|xhtml)$/i, 'browser'],
    [/\.(diff|patch)$/i, 'changes'],
    [/\.(js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|ps1|lua|sql|json|jsonc|ya?ml|toml|ini|xml|css|scss|less|vue|svelte|dart|r|pl|ex|exs)$/i, 'code'],
  ];

  function _tabKind(tab) {
    if (tab.block) return tab.block.kind || 'block';
    if (tab.modeDir) return 'folder';
    var file = tab.currentFile || {};
    if (file.isImage) return 'image';
    if (file.isVideo) return 'video';
    if (file.isPdf) return 'document';
    if (file.isXlsx) return 'table';
    if (file.isArchive) return 'archive';
    var name = tab.path || '';
    for (var i = 0; i < TAB_KIND_BY_NAME.length; i++) {
      if (TAB_KIND_BY_NAME[i][0].test(name)) return TAB_KIND_BY_NAME[i][1];
    }
    return file.isMarkdown ? 'markdown' : 'file';
  }

  function _tabIcon(tab) {
    if (tab.block) return tab.block.icon || '';
    return window.Blocks && window.Blocks.icon ? window.Blocks.icon(_tabKind(tab)) : '';
  }

  // --- tab order ---------------------------------------------------------------

  /** A tab's place in a saved order: files by path, blocks by what they show. */
  function _tabOrderKey(tab) {
    return tab.block ? 'block:' + tab.block.persistKey : 'file:' + tab.path;
  }

  /** Puts tabs back in the order they were saved in; ones it does not know stay after. */
  function _applySavedTabOrder() {
    if (!_savedTabOrder || _dockTabs.length < 2) return;
    var rank = {};
    _savedTabOrder.forEach(function (key, i) { rank[key] = i; });
    var place = function (tab, i) {
      var r = rank[_tabOrderKey(tab)];
      return r == null ? _savedTabOrder.length + i : r;
    };
    var placed = _dockTabs.map(function (tab, i) { return { tab: tab, at: place(tab, i) }; });
    placed.sort(function (a, b) { return a.at - b.at; });
    _dockTabs = placed.map(function (entry) { return entry.tab; });
  }

  /** Moves a tab before or after another, or by a step; saves the order. */
  function _moveDockTab(tabId, targetId, after) {
    var from = -1;
    for (var i = 0; i < _dockTabs.length; i++) if (_dockTabs[i].id === tabId) from = i;
    if (from < 0 || tabId === targetId) return false;
    var moved = _dockTabs.splice(from, 1)[0];
    var to = -1;
    for (var j = 0; j < _dockTabs.length; j++) if (_dockTabs[j].id === targetId) to = j;
    if (to < 0) {
      _dockTabs.splice(from, 0, moved);
      return false;
    }
    _dockTabs.splice(after ? to + 1 : to, 0, moved);
    _renderDockTabs();
    _persistDockState();
    _syncWindowOp({ type: 'reorder', order: _dockTabs.map(_tabOrderKey).slice(0, MAX_PERSISTED_TAB_ORDER) });
    // Blocks keep their own order too, for when they come back without a file tab.
    if (_blockOrderListener) {
      _blockOrderListener(_dockTabs.filter(function (tab) { return tab.block; }).map(function (tab) { return tab.block.key; }));
    }
    return true;
  }

  function _clearDropMarks(bar) {
    bar.querySelectorAll('.fp-drop-before, .fp-drop-after, .fp-dragging').forEach(function (node) {
      node.classList.remove('fp-drop-before', 'fp-drop-after', 'fp-dragging');
    });
  }

  /**
   * Drag a tab onto another to put it before or after it. The data type is the
   * panel's own, so a tab dropped on the terminal is not pasted into it as text.
   */
  function _bindTabDrag(item, tab, bar) {
    item.draggable = true;
    var side = function (e) {
      var rect = item.getBoundingClientRect();
      return e.clientX > rect.left + rect.width / 2;
    };
    item.addEventListener('dragstart', function (e) {
      _draggedTabId = tab.id;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(TAB_DRAG_TYPE, String(tab.id));
      }
      item.classList.add('fp-dragging');
    });
    item.addEventListener('dragend', function () {
      _draggedTabId = null;
      _clearDropMarks(bar);
    });
    item.addEventListener('dragover', function (e) {
      if (_draggedTabId == null || _draggedTabId === tab.id) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      var after = side(e);
      item.classList.toggle('fp-drop-after', after);
      item.classList.toggle('fp-drop-before', !after);
    });
    item.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && item.contains(e.relatedTarget)) return;
      item.classList.remove('fp-drop-before', 'fp-drop-after');
    });
    item.addEventListener('drop', function (e) {
      if (_draggedTabId == null) return;
      e.preventDefault();
      var dragged = _draggedTabId;
      _draggedTabId = null;
      _clearDropMarks(bar);
      _moveDockTab(dragged, tab.id, side(e));
    });
  }

  function _activeDockTab() {
    for (var i = 0; i < _dockTabs.length; i++) {
      if (_dockTabs[i].id === _activeDockTabId) return _dockTabs[i];
    }
    return null;
  }

  function _fileTabs() {
    return _dockTabs.filter(function (tab) { return !tab.block; });
  }

  function _saveActiveDockTab() {
    if (_placement !== 'side') return;
    var tab = _activeDockTab();
    if (!tab || tab.block) return;
    tab.currentFile = _currentFile;
    tab.paneId = _currentPaneId;
    tab.source = _currentSource;
    tab.dirContext = _dirContext;
    tab.placementButton = _placementButton;
    tab.maximizeButton = _maximizeButton;
    tab.refreshButton = _refreshButton;
    tab.previewReady = _previewReady;
    tab.maximized = _maximized;
    tab.modeDir = _dockOverlay && _dockOverlay.classList.contains('fp-mode-dir');
    tab.hasBack = _dockOverlay && _dockOverlay.classList.contains('fp-has-back');
    tab.scrollState = _capturePreviewScroll(tab.modal.querySelector('.fp-body'));
    if (_currentFile && _currentFile.absPath) tab.path = _currentFile.absPath;
    _persistDockState();
  }

  function _renderDockTabs() {
    if (!_dockOverlay) return;
    var bar = _dockOverlay.querySelector('.fp-dock-tabs');
    if (!bar) return;
    var focusedTab = document.activeElement && document.activeElement.closest('.fp-dock-tab-item');
    var focusWasClose = focusedTab && document.activeElement.classList.contains('fp-dock-tab-close');
    var focusedId = focusedTab && focusedTab.getAttribute('data-tab-id');
    bar.innerHTML = '';
    _dockTabs.forEach(function (tab) {
      var item = document.createElement('div');
      item.className = 'fp-dock-tab-item' + (tab.id === _activeDockTabId ? ' active' : '')
        + (tab.unread && tab.id !== _activeDockTabId ? ' is-unread' : '')
        + (tab.highlightUntil > Date.now() ? ' is-new' : '');
      item.setAttribute('data-tab-id', tab.id);
      var select = document.createElement('button');
      select.type = 'button';
      select.className = 'fp-dock-tab';
      select.setAttribute('role', 'tab');
      select.id = 'fp-tab-' + tab.id;
      select.tabIndex = tab.id === _activeDockTabId ? 0 : -1;
      select.setAttribute('aria-controls', 'fp-panel-' + tab.id);
      select.setAttribute('aria-selected', tab.id === _activeDockTabId ? 'true' : 'false');
      select.title = tab.path || _tabTitle(tab);
      item.setAttribute('data-kind', _tabKind(tab));
      select.innerHTML = _tabIcon(tab);
      var label = document.createElement('span');
      label.className = 'fp-dock-tab-label';
      label.textContent = _tabTitle(tab);
      select.appendChild(label);
      if (tab.unread || tab.highlightUntil > Date.now()) {
        var badge = document.createElement('span');
        badge.className = 'fp-dock-tab-new';
        badge.textContent = '新';
        select.appendChild(badge);
        select.setAttribute('aria-label', _tabTitle(tab) + '，新打开的文档');
      }
      if (tab.block) {
        item.classList.add('is-block');
        item.classList.toggle('is-busy', !!tab.block.busy);
        if (tab.block.tooltip) select.title = tab.block.tooltip;
        else if (tab.block.subtitle) select.title = tab.block.title + ' · ' + tab.block.subtitle;
        select.addEventListener('dblclick', function () { if (tab.block.onDoubleClick) tab.block.onDoubleClick(); });
      }
      select.addEventListener('auxclick', function (e) {
        if (e.button === 1) {
          e.preventDefault();
          _closeDockTab(tab.id);
        }
      });
      _bindTabDrag(item, tab, bar);
      item.addEventListener('contextmenu', function (e) {
        if (!window.ContextMenu) return;
        e.preventDefault();
        e.stopPropagation();
        _openDockTabContextMenu(tab, e.clientX, e.clientY);
      });
      select.addEventListener('click', function () { _activateDockTab(tab.id); });
      select.addEventListener('keydown', function (e) {
        var index = _dockTabs.indexOf(tab), next;
        // Alt+Shift+←/→ moves the tab, as dragging it would.
        if (e.altKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          e.stopPropagation();
          var neighbour = _dockTabs[index + (e.key === 'ArrowRight' ? 1 : -1)];
          if (neighbour && _moveDockTab(tab.id, neighbour.id, e.key === 'ArrowRight')) {
            document.getElementById('fp-tab-' + tab.id).focus();
          }
          return;
        }
        if (e.key === 'ArrowRight') next = (index + 1) % _dockTabs.length;
        else if (e.key === 'ArrowLeft') next = (index + _dockTabs.length - 1) % _dockTabs.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = _dockTabs.length - 1;
        else if (e.key === 'Delete') {
          e.preventDefault();
          _closeDockTab(tab.id);
          var active = document.getElementById('fp-tab-' + _activeDockTabId);
          if (active) active.focus();
          return;
        } else return;
        e.preventDefault();
        _activateDockTab(_dockTabs[next].id);
        document.getElementById('fp-tab-' + _activeDockTabId).focus();
      });
      var closeTab = document.createElement('button');
      closeTab.type = 'button';
      closeTab.className = 'fp-dock-tab-close';
      closeTab.setAttribute('aria-label', '\u5173\u95ED ' + _tabTitle(tab));
      closeTab.textContent = '\u00D7';
      closeTab.addEventListener('click', function (e) {
        e.stopPropagation();
        _closeDockTab(tab.id);
      });
      item.appendChild(select);
      item.appendChild(closeTab);
      bar.appendChild(item);
    });
    if (focusedId) {
      var replacement = bar.querySelector('[data-tab-id="' + focusedId + '"] ' + (focusWasClose ? '.fp-dock-tab-close' : '.fp-dock-tab'));
      if (replacement) replacement.focus();
    }
  }

  function _isActiveEditorTarget(target, root) {
    var node = (target && target.nodeType === 1) ? target : (target && target.parentElement) || null;
    if (node && node.nodeType === 1) {
      if (node.isContentEditable) return true;
      if (node.closest && node.closest('.fp-md-editor, .ProseMirror, .cm-editor, [contenteditable="true"], [data-fp-hold-refresh]')) return true;
    }
    var active = document.activeElement;
    if (active && active !== node && active.nodeType === 1 && (!root || root.contains(active))) {
      if (active.isContentEditable) return true;
      if (active.closest && active.closest('.fp-md-editor, .ProseMirror, .cm-editor, [contenteditable="true"], [data-fp-hold-refresh]')) return true;
    }
    return false;
  }

  function _isEditingTarget(target, root) {
    if (_isActiveEditorTarget(target, root)) return true;
    var node = (target && target.nodeType === 1) ? target : (target && target.parentElement) || null;
    if (node && node.nodeType === 1 && /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)) return true;
    var active = document.activeElement;
    if (active && active !== node && active.nodeType === 1 && (!root || root.contains(active)) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return true;
    return false;
  }

  function _hasDirtyEditor(root) {
    if (!root || !root.querySelectorAll) return false;
    var editors = root.querySelectorAll('.fp-md-editor');
    for (var i = 0; i < editors.length; i++) {
      var ed = editors[i];
      if (typeof ed.__fpEditorDirty === 'function' ? ed.__fpEditorDirty() : ed.getAttribute('data-fp-dirty') === '1') {
        return true;
      }
    }
    return false;
  }

  function _pauseEditors(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('.fp-md-editor').forEach(function (ed) {
      if (typeof ed.__fpEditorPause === 'function') ed.__fpEditorPause();
    });
  }

  function _rebindEditors(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('.fp-md-editor').forEach(function (ed) {
      if (typeof ed.__fpEditorRebindObserver === 'function') ed.__fpEditorRebindObserver();
    });
  }

  function _confirmDiscardDirty(root, proceed) {
    if (!_hasDirtyEditor(root)) { proceed(); return; }
    if (window.Blocks && window.Blocks.ui && typeof window.Blocks.ui.confirmAction === 'function') {
      window.Blocks.ui.confirmAction({
        title: '放弃未保存的修改？',
        message: '当前文档有尚未保存的编辑内容，关闭将丢失这些改动。',
        confirmLabel: '放弃并关闭',
        danger: true,
      }).then(function (ok) { if (ok) proceed(); });
      return;
    }
    if (typeof window.showConfirm === 'function') {
      window.showConfirm({
        title: '放弃未保存的修改？',
        message: '当前文档有尚未保存的编辑内容，关闭将丢失这些改动。',
        confirmText: '放弃并关闭',
        danger: true,
      }).then(function (ok) { if (ok) proceed(); });
      return;
    }
    proceed();
  }

  function _ensureDockOverlay() {
    if (_dockOverlay) return;
    _dockReturnFocus = _modalReturnFocus;
    _dockOverlay = document.createElement('div');
    _dockOverlay.className = 'fp-overlay fp-side fp-dock';
    _dockOverlay.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Esc while editing a file or typing in a block input/textarea/editor is not "hide".
      if (_isEditingTarget(e.target, _dockOverlay)) return;
      e.preventDefault();
      e.stopPropagation();
      _hideDock();
      if (_dockRestoreButton) _dockRestoreButton.focus();
    });
    var tabs = document.createElement('div');
    tabs.className = 'fp-dock-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '\u6587\u4EF6\u9884\u89C8\u6807\u7B7E');
    if (window.ContextMenu && window.ContextMenu.installLongPress) {
      window.ContextMenu.installLongPress(tabs, '.fp-dock-tab-item', function (el, coords) {
        var id = Number(el.getAttribute('data-tab-id'));
        var match = _dockTabs.find(function (t) { return t.id === id; });
        if (match) _openDockTabContextMenu(match, coords.clientX, coords.clientY);
      });
    }
    var panels = document.createElement('div');
    panels.className = 'fp-dock-panels';
    _dockOverlay.appendChild(tabs);
    _dockOverlay.appendChild(panels);
  }

  function _removeDockRestoreButton() {
    if (_dockRestoreButton) _dockRestoreButton.remove();
    _dockRestoreButton = null;
  }

  function _resolveTargetDockWidth(savedWidth, savedRatio, ratioForWidth, bounds) {
    var available = bounds.available;
    var ratio = Number(savedRatio);
    var width = Number(savedWidth) || 0;
    var boundWidth = Number(ratioForWidth) || 0;
    var ratioValid = isFinite(ratio) && ratio > 0 && ratio <= 0.7;
    var widthMatchesRatio = ratioValid && (!width || (boundWidth > 0 && Math.abs(width - boundWidth) <= 1));
    if (ratioValid && available > 0 && widthMatchesRatio) {
      _dockWidthRatio = ratio;
      return _clampSideWidth(Math.round(available * ratio));
    }
    var clamped = _clampSideWidth(width);
    _dockWidthRatio = _ratioFromWidth(clamped, available);
    return clamped;
  }

  function _showDock(preserveRequest) {
    if (!_dockOverlay || _dockTabs.length === 0 || !_canDockRight()) return;
    _dockHidden = false;
    _removeDockRestoreButton();
    var layout = _dockLayout();
    if (layout && !_restoringHidden && _dockOverlay.parentNode !== layout) layout.appendChild(_dockOverlay);
    if (_dockOverlay.isConnected) {
      _dockOverlay.removeAttribute('data-fp-parked');
      _rebindEditors(_dockOverlay);
    }
    var bounds = _sideWidthBounds();
    var savedWidth = 0;
    var savedRatio = 0;
    var savedRatioForWidth = 0;
    var persisted = _loadDockState();
    if (persisted) {
      savedWidth = persisted.width;
      savedRatio = persisted.ratio || 0;
      savedRatioForWidth = persisted.ratioForWidth || 0;
    }
    // A dock holding only blocks has no saved file state yet: check per-window prefs, then keep its current width.
    if (!savedRatio && !savedWidth) {
      var dockPrefs = _loadPrefs(_dockContextKey);
      if (dockPrefs) {
        if (Number(dockPrefs.ratio) > 0 && Number(dockPrefs.ratio) <= 0.7) savedRatio = Number(dockPrefs.ratio);
        if (Number(dockPrefs.width) > 0) savedWidth = Number(dockPrefs.width);
      }
    }
    if (!savedRatio && !savedWidth) {
      if (_dockWidthRatio > 0) savedRatio = _dockWidthRatio;
      else savedWidth = parseFloat(_dockOverlay.style.width) || 0;
    }
    // Nothing to go on, and git needs more room than a document.
    if (!savedRatio && !savedWidth && _fileTabs().length === 0) {
      try {
        savedRatio = Number(window.localStorage.getItem(BLOCK_RATIO_KEY)) || 0;
        savedWidth = Number(window.localStorage.getItem(BLOCK_WIDTH_KEY)) || 0;
      } catch (_) {}
      if (!(savedRatio > 0 && savedRatio <= 0.7)) savedRatio = 0;
      if (!savedRatio && !savedWidth) savedWidth = BLOCK_SIDE_WIDTH;
    }
    var dockWidth = _resolveTargetDockWidth(savedWidth, savedRatio, savedRatioForWidth, bounds);
    _dockOverlay.style.flexBasis = dockWidth + 'px';
    _dockOverlay.style.width = dockWidth + 'px';
    _dockOverlay.classList.toggle('fp-restoring', _restoringDock);
    if (!_restoringHidden) {
      document.body.classList.add('fp-side-open');
      if (!_dockOverlay.classList.contains('fp-side-maximized')) _syncDockOpenWidth(dockWidth);
    }
    _activateDockTab(_activeDockTabId || _dockTabs[0].id, preserveRequest);
    _installSideResize();
    _persistDockState(dockWidth, _dockWidthRatio);
  }

  /** The dock's place in the layout, empty and invisible until _showDock fills it. */
  function _reserveDockSpace(savedWidth, savedRatio, ratioForWidth) {
    var layout = _dockLayout();
    if (!layout) return;
    _ensureDockOverlay();
    var bounds = _sideWidthBounds();
    var dockWidth = _resolveTargetDockWidth(savedWidth, savedRatio, ratioForWidth, bounds);
    _dockOverlay.style.flexBasis = dockWidth + 'px';
    _dockOverlay.style.width = dockWidth + 'px';
    _dockOverlay.classList.add('fp-restoring');
    layout.appendChild(_dockOverlay);
    document.body.classList.add('fp-side-open');
    _syncDockOpenWidth(dockWidth);
  }

  function _hideDock(persistHidden) {
    if (!_dockOverlay) return;
    var modalOpen = _overlay && _overlay !== _dockOverlay && _placement !== 'side';
    if (!modalOpen && _shareDialogClose) _shareDialogClose(false);
    _pauseVideos(_dockOverlay);
    _pauseEditors(_dockOverlay);
    _disposeXlsxPopovers(_dockOverlay);
    if (!modalOpen) {
      if (typeof document.__fpActiveSvgDialogClose === 'function') document.__fpActiveSvgDialogClose();
      if (typeof document.__fpActiveMermaidDialogClose === 'function') document.__fpActiveMermaidDialogClose();
      _previewGeneration++;
      _stopAutoRefresh();
      _saveActiveDockTab();
    }
    _dockHidden = true;
    _cleanupSideResize();
    _dockOverlay.setAttribute('data-fp-parked', '1');
    _dockOverlay.remove();
    document.body.classList.remove('fp-side-open');
    _syncDockOpenWidth(0);
    if (!modalOpen) {
      _placement = 'modal';
      _overlay = null;
      _currentFile = null;
      _currentPaneId = null;
      _dirContext = null;
    }
    if (!_dockRestoreButton) {
      _dockRestoreButton = document.createElement('button');
      _dockRestoreButton.type = 'button';
      _dockRestoreButton.className = 'fp-dock-restore';
      _dockRestoreButton.setAttribute('aria-label', '\u5C55\u5F00\u53F3\u4FA7\u6587\u4EF6\u9884\u89C8');
      _dockRestoreButton.addEventListener('click', function () {
        _showDock();
        var active = document.getElementById('fp-tab-' + _activeDockTabId);
        if (active) active.focus();
      });
      var layout = _dockLayout();
      if (layout) layout.appendChild(_dockRestoreButton);
    }
    if (_fileTabs().length < _dockTabs.length) _dockRestoreButton.setAttribute('aria-label', '\u5C55\u5F00\u53F3\u4FA7\u8FB9\u680F');
    _syncRestoreButton();
    if (persistHidden !== false) _persistDockState();
  }

  function _activateDockTab(tabId, preserveRequest) {
    if (!_dockOverlay) return;
    if (typeof document.__fpActiveSvgDialogClose === 'function') document.__fpActiveSvgDialogClose();
    if (typeof document.__fpActiveMermaidDialogClose === 'function') document.__fpActiveMermaidDialogClose();
    if (_placement === 'side') _saveActiveDockTab();
    var tab = null;
    for (var i = 0; i < _dockTabs.length; i++) {
      if (_dockTabs[i].id === tabId) { tab = _dockTabs[i]; break; }
    }
    if (!tab) return;
    if (!preserveRequest) _previewGeneration++;
    _activeDockTabId = tab.id;
    if (tab.unread && tab.automatic) _highlightDocumentTab(tab);
    if (document.visibilityState !== 'hidden') tab.unread = false;
    var panels = _dockOverlay.querySelector('.fp-dock-panels');
    if (panels) {
      _pauseVideos(panels);
      _pauseEditors(panels);
      _disposeXlsxPopovers(panels);
      // A file preview leaves the DOM unless it hosts an iframe or an active editor (preserve drafts & ProseMirror state); blocks stay attached and hidden.
      Array.prototype.slice.call(panels.children).forEach(function (child) {
        if (child === tab.modal) return;
        if (child.hasAttribute('data-dock-block')
          || child.querySelector('.fp-pdf-wrap iframe, .fp-html-wrap iframe[data-fp-preview-url], .fp-md-editor, [data-fp-hold-refresh]')) {
          child.hidden = true;
        } else {
          child.remove();
        }
      });
      if (tab.modal.parentNode !== panels) panels.appendChild(tab.modal);
      tab.modal.hidden = false;
      if (tab.modal.isConnected) {
        tab.modal.removeAttribute('data-fp-parked');
        _rebindEditors(tab.modal);
      }
      var mdWrap = !tab.block && tab.modal.querySelector('.fp-md-wrap');
      if (mdWrap && typeof mdWrap.__fpActivateMarkdown === 'function') mdWrap.__fpActivateMarkdown();
      if (tab.block) _restoreBlockScroll(tab.modal);
      else if (tab.scrollState) _restorePreviewScroll(tab.modal.querySelector('.fp-body'), tab.scrollState);
    }
    _overlay = _dockOverlay;
    _placement = 'side';
    _currentFile = tab.block ? null : tab.currentFile;
    _currentPaneId = tab.block ? null : tab.paneId;
    _currentSource = tab.block ? null : tab.source || null;
    _dirContext = tab.block ? null : tab.dirContext;
    _placementButton = tab.block ? null : tab.placementButton;
    _maximizeButton = tab.block ? null : tab.maximizeButton;
    _refreshButton = tab.block ? null : tab.refreshButton;
    _previewReady = !tab.block && tab.previewReady !== false;
    _maximized = !tab.block && !!tab.maximized;
    _dockOverlay.classList.toggle('fp-mode-dir', !!tab.modeDir);
    _dockOverlay.classList.toggle('fp-has-back', !!tab.hasBack);
    _dockOverlay.classList.toggle('fp-side-maximized', _maximized);
    if (document.body.classList.contains('fp-side-open')) {
      _syncDockOpenWidth(_maximized ? 0 : (parseFloat(_dockOverlay.style.width) || 0));
    }
    _syncPlacementButton();
    _syncMaximizeButton();
    if (!tab.block) _setPreviewTitle(tab.path);
    _renderDockTabs();
    _syncAutoRefresh();
    _persistDockState();
    if (!tab.block && !_restoringDock && !_quietOpen && !_dockHidden) {
      _syncWindowOp({ type: 'activate', key: 'file:' + tab.path });
    }
    if (_blockListener) _blockListener(tab.block ? tab.block.key : null);
    _acknowledgeFilePreview();
    if (tab.deferred && !_dockHidden && !_restoringDock && !_restoringHidden) {
      _hydrateDeferredTab(tab);
    }
  }

  function _previewNotices(path) {
    return window.NotificationPanel && window.NotificationPanel.previewSnapshot
      ? window.NotificationPanel.previewSnapshot({ type: 'document', path: path, contextKey: _dockContextKey }) : null;
  }

  function _acknowledgeFilePreview() {
    var tab = _activeDockTab();
    if (!tab || tab.block || !_previewReady || _placement !== 'side' || _dockHidden
      || _restoringDock || _restoringHidden || _restorePromise || !_dockOverlay || !_dockOverlay.isConnected) return;
    if (window.NotificationPanel && window.NotificationPanel.previewViewed) {
      window.NotificationPanel.previewViewed({ type: 'document', path: tab.path, contextKey: _dockContextKey,
        snapshot: tab.currentFile && tab.currentFile.noticeSnapshot });
    }
  }

  function _toggleDockMaximize() {
    if (!_dockOverlay) return;
    _maximized = !_maximized;
    _dockOverlay.classList.toggle('fp-side-maximized', _maximized && _placement === 'side');
    var active = _activeDockTab();
    if (active && active.modal) active.modal.classList.toggle('fp-maximized', _maximized);
    if (document.body.classList.contains('fp-side-open')) {
      _syncDockOpenWidth((_maximized && _placement === 'side') ? 0 : (parseFloat(_dockOverlay.style.width) || 0));
    }
    _syncMaximizeButton();
  }

  function _closeOtherDockTabs(keepTabId) {
    var ids = _dockTabs.filter(function (t) { return t.id !== keepTabId; }).map(function (t) { return t.id; });
    ids.forEach(function (id) { _closeDockTab(id); });
  }

  function _closeRightDockTabs(tabId) {
    var idx = _dockTabs.findIndex(function (t) { return t.id === tabId; });
    if (idx < 0) return;
    var ids = _dockTabs.slice(idx + 1).map(function (t) { return t.id; });
    ids.forEach(function (id) { _closeDockTab(id); });
  }

  function _openDockTabContextMenu(tab, x, y) {
    if (!window.ContextMenu) return;
    var idx = _dockTabs.indexOf(tab);
    var hasOthers = _dockTabs.length > 1;
    var hasRight = idx >= 0 && idx < _dockTabs.length - 1;
    var maximized = _dockOverlay && _dockOverlay.classList.contains('fp-side-maximized');
    var items = [];
    if (!tab.block) {
      items.push({ id: 'refresh', label: '刷新预览', action: function () {
        if (_activeDockTabId !== tab.id) _activateDockTab(tab.id);
        return _refreshCurrent(true).finally(_syncAutoRefresh);
      } });
    }
    items.push({ id: 'toggle-max', label: maximized ? '还原右侧栏' : '最大化右侧栏', action: _toggleDockMaximize });
    if (tab.path) {
      items.push({ id: 'copy-path', label: '复制路径', action: function () {
        _copyText(tab.path);
        _toast('路径已复制');
      } });
    }
    items.push(
      { separator: true },
      { id: 'close-tab', label: '关闭标签', action: function () { _closeDockTab(tab.id); } },
      { id: 'close-others', label: '关闭其他标签', disabled: !hasOthers, action: function () { _closeOtherDockTabs(tab.id); } },
      { id: 'close-right', label: '关闭右侧标签', disabled: !hasRight, action: function () { _closeRightDockTabs(tab.id); } },
      { separator: true },
      { id: 'hide-dock', label: '隐藏右侧栏', action: function () { _hideDock(); } }
    );
    window.ContextMenu.open({
      x: x,
      y: y,
      label: '右侧栏标签操作',
      items: items,
    });
  }

  function _closeDockTab(tabId, opts) {
    var index = -1;
    for (var i = 0; i < _dockTabs.length; i++) {
      if (_dockTabs[i].id === tabId) { index = i; break; }
    }
    if (index < 0) return;
    // BlockHost closes the block, and its next sync removes the tab.
    if (_dockTabs[index].block) {
      _dockTabs[index].block.onClose();
      return;
    }
    if (opts && opts.force) {
      _removeDockTab(index);
      return;
    }
    var closingTab = _dockTabs[index];
    _confirmDiscardDirty(closingTab.modal, function () {
      var curIndex = _dockTabs.indexOf(closingTab);
      if (curIndex >= 0) _removeDockTab(curIndex);
    });
  }

  function _removeDockTab(index) {
    var removed = _dockTabs[index];
    var tabId = removed.id;
    var focused = document.activeElement;
    var item = focused && focused.closest('.fp-dock-tab-item');
    var hadFocus = removed.modal.contains(focused) || (item && item.getAttribute('data-tab-id') === String(tabId));
    var wasActive = _activeDockTabId === tabId;
    var modalOpen = _overlay && _overlay !== _dockOverlay;
    _clearTabHighlightTimer(removed);
    _pauseVideos(removed.modal);
    if (removed.block) {
      _captureBlockScroll(removed.modal);
      _releaseBlockFrame(removed.modal);
    } else {
      _disposePreview(removed.modal);
    }
    removed.modal.remove();
    _dockTabs.splice(index, 1);
    if (!removed.block) {
      _syncWindowOp({ type: 'remove-file', path: removed.path });
    }
    if (_switchingDockContext) return;
    _dockRestoreDeferred = false;
    if (_dockTabs.length === 0) {
      var opener = _dockReturnFocus;
      _destroyDock(false, modalOpen);
      if (hadFocus && opener && opener.isConnected) opener.focus();
      return;
    }
    if (wasActive) {
      var next = _dockTabs[Math.min(index, _dockTabs.length - 1)];
      _activeDockTabId = next.id;
      if (!_dockHidden && !modalOpen) {
        // The old active tab has already been removed; do not save its globals
        // into the replacement tab when activating the neighbour.
        _placement = 'modal';
        _activateDockTab(next.id);
      }
    }
    _renderDockTabs();
    _syncRestoreButton();
    if (hadFocus) {
      var active = document.getElementById('fp-tab-' + _activeDockTabId);
      if (active) active.focus();
    }
    _persistDockState();
  }

  function _destroyDock(preservePersisted, preserveModal) {
    var separateOverlay = _overlay && _overlay !== _dockOverlay ? _overlay : null;
    var keepModal = preserveModal && separateOverlay;
    if (!keepModal) {
      if (_shareDialogClose) _shareDialogClose(false);
      _previewGeneration++;
      _previewReady = false;
      _closeActionMenu();
      _stopAutoRefresh();
    }
    _cleanupSideResize();
    _dockWidthRatio = 0;
    if (!keepModal) _pauseVideos(separateOverlay);
    if (!keepModal) {
      _disposePreview(separateOverlay);
      if (separateOverlay) separateOverlay.remove();
    }
    _dockTabs.forEach(function (tab) {
      _clearTabHighlightTimer(tab);
      _pauseVideos(tab.modal);
      if (tab.block) {
        _captureBlockScroll(tab.modal);
        tab.modal.remove();
        _releaseBlockFrame(tab.modal);
      } else {
        _disposePreview(tab.modal);
      }
    });
    _disposePreview(_dockOverlay);
    if (_dockOverlay) _dockOverlay.remove();
    _removeDockRestoreButton();
    _dockOverlay = null;
    _dockReturnFocus = null;
    _dockTabs = [];
    _activeDockTabId = null;
    _dockHidden = false;
    if (!preservePersisted) _clearPersistedDock();
    document.body.classList.remove('fp-side-open');
    _syncDockOpenWidth(0);
    if (keepModal) return;
    _overlay = null;
    _placement = 'modal';
    _currentFile = null;
    _currentPaneId = null;
    _dirContext = null;
    _currentOpenPath = null;
    _placementButton = null;
    _maximizeButton = null;
    _refreshButton = null;
    _maximized = false;
  }

  function _dockCurrentPreview() {
    if (!_overlay || _placement === 'side' || !_canDockRight()) return false;
    _dockRestoreDeferred = false;
    var modalOverlay = _overlay;
    var modal = modalOverlay.querySelector('.fp-modal');
    if (!modal) return false;
    var path = (_currentFile && _currentFile.absPath) || _currentOpenPath || '';
    for (var i = 0; i < _dockTabs.length; i++) {
      if (path && _dockTabs[i].path === path) {
        _pauseVideos(modalOverlay);
        _disposePreview(modalOverlay);
        modalOverlay.remove();
        _activeDockTabId = _dockTabs[i].id;
        _showDock();
        _persistDockState();
        return true;
      }
    }
    _ensureDockOverlay();
    var tab = _tabFromModal(modalOverlay, modal, path);
    _dockTabs.push(tab);
    _activeDockTabId = tab.id;
    _showDock(true);
    _persistDockState();
    if (!_restoringDock && !_quietOpen) {
      _syncWindowOp({
        type: 'upsert-file',
        path: path,
        paneId: tab.paneId || null,
        unread: false,
        automatic: false,
        activate: true,
      });
    }
    return true;
  }

  /** Takes the modal preview out of the page and makes it a tab (not yet in the strip). */
  function _tabFromModal(modalOverlay, modal, path) {
    modal.setAttribute('data-fp-parked', '1');
    modal.remove();
    modalOverlay.remove();
    var tab = {
      id: _nextDockTabId++, path: path, modal: modal,
      currentFile: _currentFile, paneId: _currentPaneId, source: _currentSource, dirContext: _dirContext,
      placementButton: _placementButton, maximizeButton: _maximizeButton,
      refreshButton: _refreshButton,
      previewReady: _previewReady,
      maximized: false,
      modeDir: modalOverlay.classList.contains('fp-mode-dir'),
      hasBack: modalOverlay.classList.contains('fp-has-back'),
    };
    modal.classList.remove('fp-maximized');
    modal.id = 'fp-panel-' + tab.id;
    modal.setAttribute('role', 'tabpanel');
    modal.setAttribute('aria-labelledby', 'fp-tab-' + tab.id);
    modal.removeAttribute('aria-modal');
    return tab;
  }

  // --- Opening straight into the dock (`anymux open --dock`, agent documents) ---

  function _clearTabHighlightTimer(tab) {
    if (!tab || tab.highlightTimer == null) return;
    window.clearTimeout(tab.highlightTimer);
    tab.highlightTimer = null;
  }

  function _scheduleTabHighlightClear(tab, delayMs) {
    if (!tab) return;
    _clearTabHighlightTimer(tab);
    tab.highlightTimer = window.setTimeout(function () {
      tab.highlightTimer = null;
      if (_dockTabs.indexOf(tab) >= 0) _renderDockTabs();
    }, delayMs);
  }

  function _highlightDocumentTab(tab) {
    if (!tab) return;
    tab.highlightUntil = Date.now() + 7000;
    _scheduleTabHighlightClear(tab, 7100);
  }

  function _mergeDocumentArrivals(saved, arrivals) {
    arrivals.forEach(function (arrival) {
      var old = saved.tabs.findIndex(function (tab) { return tab.path === (arrival.replaces || arrival.path); });
      var existing = saved.tabs.findIndex(function (tab) { return tab.path === arrival.path; });
      var tab = { path: arrival.path, paneId: arrival.paneId, source: arrival.source,
        unread: true, automatic: true, fragment: arrival.fragment || null };
      if (!arrival.paneId && existing >= 0 && saved.tabs[existing].paneId) {
        tab.paneId = saved.tabs[existing].paneId;
        tab.source = saved.tabs[existing].source || { serverId: arrival.source.serverId, paneId: tab.paneId };
      }
      if (existing >= 0) saved.tabs[existing] = tab;
      else if (old >= 0) saved.tabs.splice(old, 1, tab);
      else saved.tabs.push(tab);
      if (old >= 0 && existing >= 0 && old !== existing) saved.tabs.splice(old, 1);
      if (arrival.replaces && saved.order) saved.order = saved.order.map(function (key) {
        return key === 'file:' + arrival.replaces ? 'file:' + arrival.path : key;
      });
      if (arrival.activate !== false) {
        saved.activePath = arrival.path;
        if (arrival.reveal !== false) saved.hidden = false;
        delete saved.activeBlock;
      }
    });
    saved.tabs = saved.tabs.slice(-MAX_PERSISTED_DOCK_TABS);
  }

  /** Add to the owning window without navigating or touching the live preview. */
  function queueDocked(filePath, paneId, opts) {
    opts = opts || {};
    var context = _makeDockContextKey(opts.serverId, opts.windowId, opts.instanceId);
    var key = _dockStateStorageKey(context);
    if (!context || (!key && context !== _dockContextKey)
      || typeof filePath !== 'string' || filePath.charAt(0) !== '/') return Promise.resolve('unavailable');
    if (context === _dockContextKey) _persistDockState();
    var saved = _loadDockState(context) || { version: DOCK_STATE_VERSION, tabs: [], width: 0, hidden: false };
    if (opts.activate === false && saved.tabs.length === 0
      && !(context === _dockContextKey && _dockTabs.length)) return Promise.resolve('skipped');
    var arrival = { path: filePath, paneId: paneId, activate: opts.activate,
      replaces: opts.replaces, fragment: opts.fragment,
      reveal: context !== _dockContextKey || !_dockHidden,
      source: { serverId: opts.serverId, paneId: paneId } };
    var pending = _queuedDockDocuments[context] || [];
    _queuedDockDocuments[context] = pending.filter(function (item) { return item.path !== filePath; }).concat(arrival);
    if (_dockRestoreCheckedKey === context) _dockRestoreCheckedKey = null;
    _mergeDocumentArrivals(saved, [arrival]);
    saved.version = DOCK_STATE_VERSION;
    try { if (key) window.localStorage.setItem(key, JSON.stringify(saved)); } catch (_) { /* kept in memory */ }
    if (!opts.skipServerSync && !(_applyingRemote || (window.DockSync && window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote()))) {
      _syncWindowOp({
        type: 'upsert-file',
        path: filePath,
        paneId: paneId || null,
        replaces: opts.replaces || null,
        fragment: opts.fragment || null,
        automatic: true,
        unread: true,
        activate: opts.activate !== false,
        keepUnread: true,
      }, context);
    }
    return _drainDocumentArrivals().then(function (result) { return result || 'queued'; });
  }

  function _drainDocumentArrivals() {
    var context = _dockContextKey;
    if (_drainingDocuments || _restorePromise || document.hidden || !_canDockRight()
      || (_overlay && _placement !== 'side')) return Promise.resolve();
    var pending = (_queuedDockDocuments[context] || []).slice();
    if (!pending.length) return Promise.resolve();
    _drainingDocuments = true;
    var chain = Promise.resolve();
    var outcome;
    pending.forEach(function (arrival) {
      chain = chain.then(function () {
        if (context !== _dockContextKey) return;
        return openDocked(arrival.path, arrival.paneId, {
          activate: arrival.activate, replaces: arrival.replaces, fragment: arrival.fragment,
          source: arrival.source, automatic: true,
        }).then(function (result) {
          if (['activated', 'added', 'hidden', 'exists'].indexOf(result) < 0) return;
          outcome = result;
          _queuedDockDocuments[context] = (_queuedDockDocuments[context] || []).filter(function (item) { return item !== arrival; });
          if (context === _dockContextKey) _persistDockState();
        });
      });
    });
    return chain.then(function () { return outcome; }).finally(function () {
      _drainingDocuments = false;
      // Only retry arrivals received while loading. A failed read waits for
      // another visit, rather than turning into an immediate retry loop.
      if ((_queuedDockDocuments[_dockContextKey] || []).some(function (item) { return context !== _dockContextKey || pending.indexOf(item) < 0; })) {
        return _drainDocumentArrivals();
      }
    });
  }

  function _findFileTab(path) {
    if (!path) return null;
    for (var i = 0; i < _dockTabs.length; i++) {
      if (!_dockTabs[i].block && _dockTabs[i].path === path) return _dockTabs[i];
    }
    return null;
  }

  function _syncRestoreButton() {
    if (!_dockRestoreButton) return;
    var unread = _dockTabs.some(function (tab) { return tab.unread; });
    var unreadBlock = _dockTabs.some(function (tab) { return tab.block && tab.unread; });
    _dockRestoreButton.replaceChildren();
    _dockRestoreButton.appendChild(document.createTextNode('预览 '));
    var countEl = document.createElement('span');
    countEl.className = 'fp-dock-restore-count';
    countEl.textContent = String(_dockTabs.length);
    _dockRestoreButton.appendChild(countEl);
    if (unread) {
      var unreadEl = document.createElement('span');
      unreadEl.className = 'fp-dock-restore-unread';
      unreadEl.textContent = unreadBlock ? ' · 新内容' : ' · 新文档';
      _dockRestoreButton.appendChild(unreadEl);
    }
    _dockRestoreButton.classList.toggle('has-unread', unread);
    _dockRestoreButton.title = unread ? (unreadBlock ? '有新内容' : '有新文档') : '';
  }

  /**
   * The collapsed dock takes the quiet preview as a tab without showing itself:
   * showing would resize the terminal, and the person chose to collapse it.
   */
  function _stashInHiddenDock(modalOverlay, modal, path) {
    _dockRestoreDeferred = false;
    var tab = _tabFromModal(modalOverlay, modal, path);
    tab.unread = true;
    _dockTabs.push(tab);
    // As _hideDock leaves things: nothing is live while the dock is collapsed.
    _previewGeneration++;
    _stopAutoRefresh();
    _placement = 'modal';
    _overlay = null;
    _currentFile = null;
    _currentPaneId = null;
    _currentSource = null;
    _dirContext = null;
    _currentOpenPath = null;
    _placementButton = null;
    _maximizeButton = null;
    _refreshButton = null;
    _maximized = false;
    _syncRestoreButton();
    _persistDockState();
    return tab;
  }

  /** Puts `tab` where `replaced` was and closes `replaced`, keeping which one is in front. */
  function _replaceTab(tab, replaced) {
    if (!replaced || replaced === tab) return;
    var wasActive = _activeDockTabId === replaced.id;
    _dockTabs.splice(_dockTabs.indexOf(tab), 1);
    _dockTabs.splice(_dockTabs.indexOf(replaced), 0, tab);
    if (wasActive) {
      tab.unread = false;
      if (_dockHidden) _activeDockTabId = tab.id;
      else _activateDockTab(tab.id);
    }
    _removeDockTab(_dockTabs.indexOf(replaced));
  }

  function _scrollToFragment(tab, fragment) {
    if (!fragment || !tab || !tab.modal) return;
    var run = function () {
      _scrollMarkdownHeading(tab.modal.querySelector('.fp-md-wrap'), fragment);
    };
    if (window.requestAnimationFrame) window.requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function _restoreFocus(element) {
    if (element && element !== document.activeElement && element.isConnected && typeof element.focus === 'function') {
      try { element.focus({ preventScroll: true }); } catch (_) { element.focus(); }
    }
  }

  /**
   * Opens a file straight into the dock, for `anymux open --dock` and for
   * documents agents write. No modal appears and the keyboard stays where it
   * is: the person may be typing to the agent. `opts`: { activate (default
   * true; false adds the tab behind the current one), replaces (the path of a
   * tab this one takes over), fragment (a Markdown heading), source }.
   *
   * Resolves to what happened: 'activated', 'added' (behind the current tab),
   * 'exists' (already a tab, left as it was), 'hidden' (added to a collapsed
   * dock, which stays collapsed), 'skipped' (a background document with no dock
   * to join), 'busy' (a modal is open) or 'unavailable' (no room for a dock).
   */
  function openDocked(filePath, paneId, opts) {
    opts = opts || {};
    if (_restorePromise) {
      return _restorePromise.then(function () { return openDocked(filePath, paneId, opts); });
    }
    if (typeof filePath !== 'string' || filePath.charAt(0) !== '/' || !_canDockRight()) return Promise.resolve('unavailable');
    if (window.NotificationPanel && typeof window.NotificationPanel.close === 'function') {
      try { window.NotificationPanel.close(); } catch (_) {}
    }
    if (_overlay && _placement !== 'side') return Promise.resolve('busy');
    var activate = opts.activate !== false;
    var replaced = opts.replaces ? _findFileTab(opts.replaces) : null;
    var existing = _findFileTab(filePath);
    if (existing) {
      var source = opts.source || _sourceForPane(paneId);
      var sourcePaneId = source.paneId || paneId;
      var dirty = false;
      if (sourcePaneId) {
        existing.paneId = sourcePaneId;
        existing.source = { serverId: source.serverId, paneId: sourcePaneId };
        if (existing.id === _activeDockTabId) {
          _currentPaneId = sourcePaneId;
          _currentSource = existing.source;
        }
        _decorate(existing.modal.querySelector('.fp-body'), existing.currentFile, existing.source);
        dirty = true;
      }
      if (opts.fragment && existing.fragment !== opts.fragment) {
        existing.fragment = opts.fragment;
        dirty = true;
      }
      if (replaced && replaced !== existing) _removeDockTab(_dockTabs.indexOf(replaced));
      if (!activate) {
        if (dirty) _persistDockState();
        if (!opts.skipServerSync && dirty) {
          _syncWindowOp({
            type: 'upsert-file',
            path: filePath,
            paneId: existing.paneId || null,
            replaces: opts.replaces || null,
            fragment: existing.fragment || null,
            automatic: opts.automatic === true,
            unread: !!existing.unread,
            activate: false,
            keepUnread: true,
          });
        }
        return Promise.resolve('exists');
      }
      if (_dockHidden) {
        existing.unread = true;
        _syncRestoreButton();
        _persistDockState();
        if (!opts.skipServerSync) {
          _syncWindowOp({
            type: 'upsert-file',
            path: filePath,
            paneId: existing.paneId || null,
            replaces: opts.replaces || null,
            fragment: existing.fragment || null,
            automatic: opts.automatic === true,
            unread: true,
            activate: true,
            keepUnread: true,
          });
        }
        return Promise.resolve('hidden');
      }
      if (dirty) _persistDockState();
      _activateDockTab(existing.id);
      if (opts.automatic) { existing.automatic = true; _highlightDocumentTab(existing); _renderDockTabs(); }
      _scrollToFragment(existing, opts.fragment);
      if (!opts.skipServerSync) {
        _syncWindowOp({
          type: 'upsert-file',
          path: filePath,
          paneId: existing.paneId || null,
          replaces: opts.replaces || null,
          fragment: existing.fragment || null,
          automatic: opts.automatic === true,
          unread: false,
          activate: true,
        });
      }
      return Promise.resolve('activated');
    }
    // A log that changes all the time is not worth making room for.
    if (!activate && !_dockTabs.length) return Promise.resolve('skipped');

    var contextKey = _dockContextKey;
    var generation = _dockContextGeneration;
    var focus = document.activeElement;
    var previous = _activeDockTabId;
    var quietOverlay;
    var opened;
    _quietOpen = true;
    try {
      opened = openFile(filePath, paneId, { source: opts.source, markdownFragment: opts.fragment });
      quietOverlay = _overlay;
    } finally {
      _quietOpen = false;
    }
    return Promise.resolve(opened).then(function (ok) {
      var ours = !!quietOverlay && _overlay === quietOverlay;
      if (ok !== true || !ours || !_isDockContextCurrent(contextKey, generation) || !_canDockRight()) {
        if (ours) close();
        else if (quietOverlay && quietOverlay.isConnected) {
          // Something else took the preview over (a tab click): drop the offstage one.
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        _restoreFocus(focus);
        return false;
      }
      var modal = quietOverlay.querySelector('.fp-modal');
      var path = (_currentFile && _currentFile.absPath) || filePath;
      if (!modal) {
        if (ours) close();
        else if (quietOverlay.isConnected) {
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        _restoreFocus(focus);
        return false;
      }
      // Another request for the same path finished first.
      if (_findFileTab(path)) {
        close();
        _restoreFocus(focus);
        return 'exists';
      }
      var tab;
      if (_dockOverlay && _dockHidden) {
        tab = _stashInHiddenDock(quietOverlay, modal, path);
        tab.automatic = opts.automatic === true;
        tab.fragment = opts.fragment || null;
        _replaceTab(tab, replaced && _dockTabs.indexOf(replaced) >= 0 ? replaced : null);
        if (!opts.skipServerSync) {
          _syncWindowOp({
            type: 'upsert-file',
            path: path,
            paneId: tab.paneId || null,
            replaces: opts.replaces || null,
            fragment: tab.fragment || null,
            automatic: tab.automatic,
            unread: true,
            activate: activate,
            keepUnread: true,
          });
        }
        _restoreFocus(focus);
        return 'hidden';
      }
      _dockCurrentPreview();
      tab = _activeDockTab();
      tab.fragment = opts.fragment || null;
      if (opts.automatic) { tab.automatic = true; _highlightDocumentTab(tab); }
      quietOverlay.classList.remove('fp-restoring');
      if (_dockOverlay) _dockOverlay.classList.remove('fp-restoring');
      if (!activate && previous != null && previous !== tab.id && _dockTabs.some(function (t) { return t.id === previous; })) {
        tab.unread = true;
        _activateDockTab(previous);
      }
      _replaceTab(tab, replaced && _dockTabs.indexOf(replaced) >= 0 ? replaced : null);
      _renderDockTabs();
      _persistDockState();
      if (!opts.skipServerSync) {
        _syncWindowOp({
          type: 'upsert-file',
          path: path,
          paneId: tab.paneId || null,
          replaces: opts.replaces || null,
          fragment: tab.fragment || null,
          automatic: !!tab.automatic,
          unread: !!tab.unread,
          activate: activate,
          keepUnread: !!tab.unread,
        });
      }
      _restoreFocus(focus);
      return activate ? 'activated' : 'added';
    });
  }

  // --- Tool blocks in the dock ---

  function _findBlockTab(key) {
    for (var i = 0; i < _dockTabs.length; i++) {
      if (_dockTabs[i].block && _dockTabs[i].block.key === key) return _dockTabs[i];
    }
    return null;
  }

  function _releaseBlockFrame(frame) {
    frame.removeAttribute('data-dock-block');
    frame.removeAttribute('aria-labelledby');
    frame.removeAttribute('id');
    frame.setAttribute('role', 'region');
  }

  /** Puts declared blocks into the dock whenever one can exist. */
  function _syncBlockArrival(tab) {
    if (!tab.block.arrivalId || tab.arrivalId === tab.block.arrivalId) return;
    tab.arrivalId = tab.block.arrivalId;
    tab.unread = !!tab.block.unread;
    tab.automatic = true;
    if (tab.unread) _highlightDocumentTab(tab);
  }

  function _mountBlockTabs(opts) {
    opts = opts || {};
    if (!_blockTabs.length || _restoringDock || _switchingDockContext) return;
    // A file modal owns the preview globals; close() mounts once it is gone.
    if (_overlay && _placement !== 'side') return;
    if (!_canDockRight()) return;
    var blockPrefs = _fileTabs().length === 0 ? _loadPrefs(_dockContextKey) : null;
    if (blockPrefs) {
      if (!_savedTabOrder && Array.isArray(blockPrefs.order)) _savedTabOrder = blockPrefs.order;
      if (!_pendingBlockKey && typeof blockPrefs.activeBlock === 'string') _pendingBlockKey = blockPrefs.activeBlock;
    }
    var restoreHiddenBlocks = !!(blockPrefs && blockPrefs.hidden === true && (!_dockOverlay || !_dockOverlay.isConnected || _placement !== 'side' || _overlay !== _dockOverlay) && !_dockHidden);
    _blockTabs.forEach(function (block) {
      if (_findBlockTab(block.key)) return;
      _ensureDockOverlay();
      if (blockPrefs && blockPrefs.width > 0 && !_dockOverlay.style.width) {
        var clamped = _clampSideWidth(blockPrefs.width);
        _dockOverlay.style.flexBasis = clamped + 'px';
        _dockOverlay.style.width = clamped + 'px';
        if (document.body.classList.contains('fp-side-open') && !_dockOverlay.classList.contains('fp-side-maximized')) {
          _syncDockOpenWidth(clamped);
        }
      }
      var id = _nextDockTabId++;
      block.element.id = 'fp-panel-' + id;
      block.element.setAttribute('role', 'tabpanel');
      block.element.setAttribute('aria-labelledby', 'fp-tab-' + id);
      block.element.setAttribute('data-dock-block', '');
      block.element.hidden = true;
      var tab = { id: id, block: block, path: '', modal: block.element };
      _syncBlockArrival(tab);
      _dockTabs.push(tab);
    });
    _applySavedTabOrder();
    if (_dockTabs.length > 0) _dockRestoreDeferred = false;
    if (opts.deferShow || !_dockOverlay) return;
    if (!_activeDockTabId) {
      var preferred = _blockTabs.filter(function (block) { return block.active; })[0];
      if (preferred) _activeDockTabId = _findBlockTab(preferred.key).id;
    }
    // The block that was on top when this window's dock was last saved.
    var pendingTab = null;
    if (_pendingBlockKey) {
      var pending = _blockTabs.filter(function (block) { return block.persistKey === _pendingBlockKey; })[0];
      if (pending) {
        _pendingBlockKey = null;
        pendingTab = _findBlockTab(pending.key);
      }
    }
    if (restoreHiddenBlocks) {
      if (pendingTab) _activeDockTabId = pendingTab.id;
      _hideDock(false);
      return;
    }
    if (_dockHidden) {
      if (pendingTab) _activeDockTabId = pendingTab.id;
      _syncRestoreButton();
      return;
    }
    if (pendingTab) _activeDockTabId = pendingTab.id;
    var dockLive = _dockOverlay.isConnected && _placement === 'side' && _overlay === _dockOverlay && !!_activeDockTab();
    if (dockLive) {
      _renderDockTabs();
      if (pendingTab) _activateDockTab(pendingTab.id);
    } else {
      _showDock(true);
    }
  }

  /** Declares the blocks that belong in the dock; anything else leaves it. */
  function _syncBlockTabs(blocks) {
    var arrived = blocks.find(function (block) {
      var tab = _findBlockTab(block.key);
      return block.active && block.unread && (!tab || tab.arrivalId !== block.arrivalId);
    });
    if (arrived) _pendingBlockKey = arrived.persistKey;
    var byKey = {};
    blocks.forEach(function (block) { byKey[block.key] = block; });
    for (var i = _dockTabs.length - 1; i >= 0; i--) {
      if (_dockTabs[i].block && !byKey[_dockTabs[i].block.key]) _removeDockTab(i);
    }
    _blockTabs = blocks;
    _dockTabs.forEach(function (tab) {
      if (tab.block) {
        tab.block = byKey[tab.block.key];
        tab.modal = tab.block.element;
        _syncBlockArrival(tab);
      }
    });
    _mountBlockTabs();
    if (_dockOverlay && _dockTabs.length) _renderDockTabs();
  }

  function _activateBlockTab(key) {
    var tab = _findBlockTab(key);
    if (!tab) return false;
    _pendingBlockKey = null;
    if (_overlay && _placement !== 'side') {
      // Shown when the file modal on top of it closes.
      _activeDockTabId = tab.id;
      return true;
    }
    if (_dockHidden || !_dockOverlay.isConnected) {
      _activeDockTabId = tab.id;
      _showDock();
    } else {
      _activateDockTab(tab.id);
    }
    // Opened next to a narrow document: give the block room to work.
    if (_sideSetWidth && _dockOverlay && _dockOverlay.isConnected) {
      var current = parseFloat(_dockOverlay.style.width) || 0;
      if (current && current < BLOCK_SIDE_WIDTH) _persistDockState(_sideSetWidth(BLOCK_SIDE_WIDTH));
    }
    return true;
  }

  function _isDockContextCurrent(contextKey, generation) {
    return !!contextKey
      && contextKey === _dockContextKey
      && generation === _dockContextGeneration;
  }

  function _dockCacheLimits() {
    var constrained = _isMobileReader();
    if (!constrained && typeof navigator !== 'undefined' && Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 4) {
      constrained = true;
    }
    if (!constrained && typeof performance !== 'undefined' && performance.memory
      && Number(performance.memory.jsHeapSizeLimit) > 0
      && (Number(performance.memory.usedJSHeapSize) / Number(performance.memory.jsHeapSizeLimit)) > 0.72) {
      constrained = true;
    }
    return constrained ? DOCK_CACHE_CONSTRAINED : DOCK_CACHE_DESKTOP;
  }

  function _tabMemoryWeight(tab) {
    if (!tab || tab.block || tab.deferred) return { weight: 0, iframes: 0 };
    if (tab.modal && tab.modal.querySelector && tab.modal.querySelector('iframe')) {
      return { weight: 6, iframes: 1 };
    }
    var kind = _tabKind(tab);
    if (kind === 'image' || kind === 'video' || kind === 'table' || kind === 'archive' || kind === 'notebook' || kind === 'database') {
      return { weight: 2, iframes: 0 };
    }
    return { weight: 1, iframes: 0 };
  }

  function _evictParkedDock(contextKey) {
    var entry = contextKey ? _dockCache.get(contextKey) : null;
    if (!entry) return false;
    _dockCache.delete(contextKey);
    if (entry.evictTimer != null) {
      window.clearTimeout(entry.evictTimer);
      entry.evictTimer = null;
    }
    (entry.tabs || []).forEach(function (tab) {
      _clearTabHighlightTimer(tab);
      _pauseVideos(tab.modal);
      _disposePreview(tab.modal);
      if (tab.modal && tab.modal.parentNode) tab.modal.remove();
    });
    return true;
  }

  function _clearDockCache() {
    Array.from(_dockCache.keys()).forEach(_evictParkedDock);
  }

  function _enforceDockCacheBudget() {
    var limits = _dockCacheLimits();
    var totalWeight = 0;
    var totalIframes = 0;
    _dockCache.forEach(function (entry) {
      totalWeight += entry.weight || 0;
      totalIframes += entry.iframes || 0;
    });
    while (_dockCache.size > limits.maxWindows || totalWeight > limits.maxWeight || totalIframes > limits.maxIframes) {
      var oldestKey = _dockCache.keys().next().value;
      if (!oldestKey) break;
      var oldest = _dockCache.get(oldestKey);
      totalWeight -= (oldest && oldest.weight) || 0;
      totalIframes -= (oldest && oldest.iframes) || 0;
      _evictParkedDock(oldestKey);
    }
  }

  function _parkCurrentDock(contextKey) {
    if (!contextKey || _restoringDock || _skipParkNextSwitch) return false;
    var fileTabs = _fileTabs();
    if (fileTabs.length === 0) {
      _evictParkedDock(contextKey);
      return false;
    }
    var active = _activeDockTab();
    if (_placement === 'side') _saveActiveDockTab();
    var limits = _dockCacheLimits();
    var weight = 0;
    var iframes = 0;
    fileTabs.forEach(function (tab) {
      var cost = _tabMemoryWeight(tab);
      weight += cost.weight;
      iframes += cost.iframes;
    });
    if (weight > limits.maxWeight || iframes > limits.maxIframes) {
      _evictParkedDock(contextKey);
      return false;
    }
    _evictParkedDock(contextKey);
    var bounds = _sideWidthBounds();
    var width = 0;
    if (_dockOverlay) {
      width = parseFloat(_dockOverlay.style.flexBasis)
        || (_dockOverlay.isConnected ? _dockOverlay.getBoundingClientRect().width : 0)
        || parseFloat(_dockOverlay.style.width) || 0;
    }
    var ratio = (_dockWidthRatio > 0 && _dockWidthRatio <= 0.7)
      ? _dockWidthRatio
      : (width > 0 && bounds.available > 0 ? _ratioFromWidth(width, bounds.available) : 0);
    fileTabs.forEach(function (tab) {
      _clearTabHighlightTimer(tab);
      _pauseVideos(tab.modal);
      _pauseEditors(tab.modal);
      _disposeXlsxPopovers(tab.modal);
      if (tab.modal) tab.modal.setAttribute('data-fp-parked', '1');
      if (tab.modal && tab.modal.parentNode) tab.modal.remove();
    });
    var entry = {
      tabs: fileTabs,
      activePath: active && !active.block ? active.path : null,
      activeBlockKey: active && active.block ? active.block.persistKey : null,
      hidden: _dockHidden,
      width: width > 0 ? Math.round(width) : 0,
      ratio: ratio > 0 && ratio <= 0.7 ? ratio : 0,
      ratioForWidth: width > 0 ? Math.round(width) : 0,
      order: _dockTabs.map(_tabOrderKey).slice(0, MAX_PERSISTED_TAB_ORDER),
      parkedAt: Date.now(),
      weight: weight,
      iframes: iframes,
      needsThemeSync: false,
      evictTimer: null,
    };
    if (limits.ttlMs > 0) {
      entry.evictTimer = window.setTimeout(function () {
        entry.evictTimer = null;
        _evictParkedDock(contextKey);
      }, limits.ttlMs);
    }
    _dockCache.set(contextKey, entry);
    _enforceDockCacheBudget();
    return _dockCache.has(contextKey);
  }

  function switchDockContext(serverId, windowId, instanceId) {
    var nextContextKey = _makeDockContextKey(serverId, windowId, instanceId);
    if (nextContextKey === _dockContextKey) {
      if (!nextContextKey) return Promise.resolve(false);
      if (_fileTabs().length > 0) {
        _mountBlockTabs();
        return Promise.resolve(true);
      }
      if (_dockRestoreCheckedKey === nextContextKey && !(_queuedDockDocuments[nextContextKey] || []).length) {
        _mountBlockTabs();
        return Promise.resolve(false);
      }
      return restoreDocked().then(function (result) { _drainDocumentArrivals(); return result; });
    }

    var oldContextKey = _dockContextKey;
    _dockRestoreCheckedKey = null;
    _dockContextGeneration++;
    if (oldContextKey) {
      if (_placement === 'side') _saveActiveDockTab();
      _dockTabs.forEach(function (tab) { if (tab.block) _captureBlockScroll(tab.modal); });
      if (!_skipParkNextSwitch) _persistDockState();
    }
    var parked = oldContextKey ? _parkCurrentDock(oldContextKey) : false;

    if (!nextContextKey) {
      if (parked) {
        _dockTabs = _dockTabs.filter(function (tab) { return !!tab.block; });
      }
      _dockRestoreDeferred = false;
      _pendingBlockKey = null;
      _savedTabOrder = null;
      _persistenceSuspended = true;
      _destroyDock(true);
      _restorePromise = null;
      _restoreContextKey = null;
      _restoringDock = false;
      _restoringHidden = false;
      _persistenceSuspended = false;
      _dockContextKey = null;
      if (window.NotificationPanel && window.NotificationPanel.syncAttention) window.NotificationPanel.syncAttention();
      _switchingDockContext = true;
      try {
        if (_blockWindowListener) _blockWindowListener();
      } finally {
        _switchingDockContext = false;
      }
      return Promise.resolve(false);
    }

    var separateOverlay = _overlay && _overlay !== _dockOverlay ? _overlay : null;
    if (separateOverlay) {
      if (_shareDialogClose) _shareDialogClose(false);
      _pauseVideos(separateOverlay);
      _disposePreview(separateOverlay);
      separateOverlay.remove();
    }
    _closeActionMenu();
    _stopAutoRefresh();
    _cleanupSideResize();
    _removeDockRestoreButton();

    _dockRestoreDeferred = false;
    _pendingBlockKey = null;
    _savedTabOrder = null;
    _restorePromise = null;
    _restoreContextKey = null;
    _restoringDock = false;
    _restoringHidden = false;
    _previewGeneration++;
    _previewReady = false;
    _placement = 'modal';
    _overlay = null;
    _currentFile = null;
    _currentPaneId = null;
    _currentSource = null;
    _dirContext = null;
    _currentOpenPath = null;
    _placementButton = null;
    _maximizeButton = null;
    _refreshButton = null;
    _maximized = false;
    _activeDockTabId = null;
    _dockHidden = false;
    _dockWidthRatio = 0;
    if (_dockOverlay) {
      _dockOverlay.style.width = '';
      _dockOverlay.style.flexBasis = '';
      _dockOverlay.classList.remove('fp-restoring', 'fp-side-maximized', 'fp-mode-dir', 'fp-has-back');
    }

    var keptBlocks = [];
    _dockTabs.forEach(function (tab) {
      if (tab.block) {
        keptBlocks.push(tab);
      } else if (!parked) {
        _clearTabHighlightTimer(tab);
        _pauseVideos(tab.modal);
        _disposePreview(tab.modal);
        if (tab.modal && tab.modal.parentNode) tab.modal.remove();
      }
    });
    _dockTabs = keptBlocks;

    _dockContextKey = nextContextKey;
    if (window.NotificationPanel && window.NotificationPanel.syncAttention) window.NotificationPanel.syncAttention();

    // Per-window blocks change with it while server-wide blocks (e.g. Browser) stay in place.
    _switchingDockContext = true;
    try {
      if (_blockWindowListener) _blockWindowListener();
    } finally {
      _switchingDockContext = false;
    }

    var cached = _dockCache.get(nextContextKey);
    if (cached) {
      if (!_canDockRight()) {
        _dockRestoreDeferred = true;
        if (_dockOverlay && _dockTabs.length === 0) _destroyDock(true);
        return Promise.resolve(false);
      }
      _dockCache.delete(nextContextKey);
      if (cached.evictTimer != null) {
        window.clearTimeout(cached.evictTimer);
        cached.evictTimer = null;
      }
      if (cached.needsThemeSync && window.PanelPresentation) {
        cached.tabs.forEach(function (tab) { window.PanelPresentation.sync(tab.modal); });
      }
      cached.tabs.forEach(function (tab) {
        if (!_findFileTab(tab.path)) {
          _dockTabs.push(tab);
          if (tab.highlightUntil > Date.now()) {
            _scheduleTabHighlightClear(tab, Math.max(100, tab.highlightUntil - Date.now() + 100));
          }
        }
      });
      _savedTabOrder = cached.order || null;
      _applySavedTabOrder();

      var localPrefs = _loadPrefs(nextContextKey);
      var targetHidden = (localPrefs && typeof localPrefs.hidden === 'boolean') ? localPrefs.hidden : !!cached.hidden;
      var savedWidth = (localPrefs && Number(localPrefs.width) > 0) ? Number(localPrefs.width) : cached.width;
      var savedRatio = (localPrefs && Number(localPrefs.ratio) > 0) ? Number(localPrefs.ratio) : cached.ratio;
      var targetTab = null;
      if (cached.activeBlockKey) {
        targetTab = _dockTabs.find(function (t) { return t.block && t.block.persistKey === cached.activeBlockKey; }) || null;
      }
      if (!targetTab && cached.activePath) targetTab = _findFileTab(cached.activePath);
      if (!targetTab) targetTab = _dockTabs[0] || null;

      if (targetHidden || !_canDockRight()) {
        _activeDockTabId = targetTab ? targetTab.id : null;
        if (savedRatio > 0 && savedRatio <= 0.7) _dockWidthRatio = savedRatio;
        _ensureDockOverlay();
        _hideDock(false);
        _mountBlockTabs();
        if (cached.needsThemeSync) _refreshMarkdownColorScheme();
      } else {
        _ensureDockOverlay();
        _dockOverlay.classList.remove('fp-restoring');
        var bounds = _sideWidthBounds();
        var dockWidth = _resolveTargetDockWidth(savedWidth, savedRatio, cached.ratioForWidth, bounds);
        _dockOverlay.style.flexBasis = dockWidth + 'px';
        _dockOverlay.style.width = dockWidth + 'px';
        var layout = _dockLayout();
        if (layout && _dockOverlay.parentNode !== layout) layout.appendChild(_dockOverlay);
        document.body.classList.add('fp-side-open');
        _syncDockOpenWidth(dockWidth);
        _mountBlockTabs({ deferShow: true });
        if (cached.activeBlockKey) {
          targetTab = _dockTabs.find(function (t) { return t.block && t.block.persistKey === cached.activeBlockKey; }) || targetTab;
        }
        if (targetTab) _activateDockTab(targetTab.id);
        _installSideResize();
        if (cached.needsThemeSync) {
          _refreshMermaidTheme();
          _refreshMarkdownColorScheme();
        }
      }
      _drainDocumentArrivals();
      _persistDockState();
      if (!_dockHidden && (Date.now() - (cached.parkedAt || 0)) >= AUTO_REFRESH_MS) {
        var refreshGen = _dockContextGeneration;
        var refreshKey = nextContextKey;
        window.setTimeout(function () {
          if (_isDockContextCurrent(refreshKey, refreshGen) && !_dockHidden && _placement === 'side') {
            _refreshCurrent(false).finally(_syncAutoRefresh);
          }
        }, 50);
      }
      return Promise.resolve(true);
    }

    return restoreDocked(_dockContextGeneration);
  }

  function switchViewContext(serverId, viewId) {
    return switchDockContext(serverId, viewId, 'local-view');
  }

  function _createDeferredFileTab(savedTab, contextKey) {
    _ensureDockOverlay();
    var id = _nextDockTabId++;
    var modal = document.createElement('div');
    modal.className = 'fp-modal fp-deferred-panel';
    modal.id = 'fp-panel-' + id;
    modal.setAttribute('role', 'tabpanel');
    modal.setAttribute('aria-labelledby', 'fp-tab-' + id);
    var body = document.createElement('div');
    body.className = 'fp-body';
    var loading = document.createElement('div');
    loading.className = 'fp-loading';
    loading.textContent = '加载中…';
    body.appendChild(loading);
    modal.appendChild(body);
    return {
      id: id,
      path: savedTab.path,
      modal: modal,
      currentFile: null,
      paneId: savedTab.paneId || null,
      source: savedTab.source || { serverId: contextKey.split('\u0000')[0], paneId: savedTab.paneId || null },
      dirContext: null,
      placementButton: null,
      maximizeButton: null,
      refreshButton: null,
      previewReady: false,
      maximized: false,
      unread: savedTab.unread === true,
      automatic: savedTab.automatic === true,
      fragment: savedTab.fragment || null,
      scrollState: _deserializeScrollState(savedTab.scroll),
      deferred: true,
      hydrating: false,
      hydratePromise: null,
    };
  }

  function _hydrateDeferredTab(tab) {
    if (!tab || tab.block || !tab.deferred) return Promise.resolve(false);
    if (tab.hydrating && tab.hydratePromise) return tab.hydratePromise;
    if (_overlay && _overlay !== _dockOverlay) return Promise.resolve(false);
    var contextKey = _dockContextKey;
    var generation = _dockContextGeneration;
    tab.hydrating = true;
    var quietOverlay = null;
    var opened;
    _quietOpen = true;
    try {
      opened = openFile(tab.path, tab.paneId, {
        restoring: true,
        markdownFragment: tab.fragment,
        source: tab.source || { serverId: contextKey.split('\u0000')[0], paneId: tab.paneId },
      });
      quietOverlay = _overlay;
    } finally {
      _quietOpen = false;
    }
    var p = Promise.resolve(opened).then(function (ok) {
      var ours = !!quietOverlay && _overlay === quietOverlay;
      if (!_isDockContextCurrent(contextKey, generation) || _dockTabs.indexOf(tab) < 0) {
        if (quietOverlay && quietOverlay.isConnected) {
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        if (ours) {
          _overlay = _dockOverlay;
          _placement = _dockOverlay && _dockOverlay.isConnected ? 'side' : 'modal';
        }
        return false;
      }
      if (ok !== true) {
        if (quietOverlay && quietOverlay.isConnected) {
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        if (ours) {
          _overlay = _dockOverlay;
          _placement = _dockOverlay && _dockOverlay.isConnected ? 'side' : 'modal';
          if (ok === false) {
            var idx = _dockTabs.indexOf(tab);
            if (idx >= 0) _removeDockTab(idx);
          }
          _mountBlockTabs();
        }
        return false;
      }
      if (!ours) {
        if (quietOverlay && quietOverlay.isConnected) {
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        return false;
      }
      var modal = quietOverlay.querySelector('.fp-modal');
      if (!modal) {
        if (quietOverlay.isConnected) {
          _disposePreview(quietOverlay);
          quietOverlay.remove();
        }
        _overlay = _dockOverlay;
        _placement = _dockOverlay && _dockOverlay.isConnected ? 'side' : 'modal';
        _mountBlockTabs();
        return false;
      }
      modal.remove();
      quietOverlay.remove();
      if (tab.modal && tab.modal.parentNode) tab.modal.remove();
      modal.id = 'fp-panel-' + tab.id;
      modal.setAttribute('role', 'tabpanel');
      modal.setAttribute('aria-labelledby', 'fp-tab-' + tab.id);
      modal.removeAttribute('aria-modal');
      tab.modal = modal;
      tab.currentFile = _currentFile;
      tab.paneId = _currentPaneId;
      tab.source = _currentSource;
      tab.dirContext = _dirContext;
      tab.placementButton = _placementButton;
      tab.maximizeButton = _maximizeButton;
      tab.refreshButton = _refreshButton;
      tab.previewReady = _previewReady;
      tab.deferred = false;
      if (_currentFile && _currentFile.absPath) tab.path = _currentFile.absPath;
      if (_activeDockTabId === tab.id && !_dockHidden) {
        _placement = 'modal';
        _activateDockTab(tab.id);
        _mountBlockTabs();
      } else {
        _overlay = _dockOverlay;
        _placement = _dockOverlay && _dockOverlay.isConnected ? 'side' : 'modal';
        _renderDockTabs();
        _persistDockState();
        _mountBlockTabs();
      }
      return true;
    }).catch(function () {
      if (quietOverlay && quietOverlay.isConnected) {
        _disposePreview(quietOverlay);
        quietOverlay.remove();
      }
      if (quietOverlay && _overlay === quietOverlay) {
        _overlay = _dockOverlay;
        _placement = _dockOverlay && _dockOverlay.isConnected ? 'side' : 'modal';
        _mountBlockTabs();
      }
      return false;
    }).finally(function () {
      tab.hydrating = false;
      tab.hydratePromise = null;
    });
    tab.hydratePromise = p;
    return p;
  }

  function restoreDocked(expectedGeneration) {
    var contextKey = _dockContextKey;
    var generation = expectedGeneration == null ? _dockContextGeneration : expectedGeneration;
    if (!contextKey || !_isDockContextCurrent(contextKey, generation)) return Promise.resolve(false);
    if (_restorePromise && _restoreContextKey === contextKey) return _restorePromise;
    if (_fileTabs().length > 0) {
      if (_dockHidden) _hideDock();
      else _showDock();
      _mountBlockTabs();
      return Promise.resolve(true);
    }
    var saved = _loadDockState();
    var restoringArrivals = (_queuedDockDocuments[contextKey] || []).slice();
    if (restoringArrivals.length) {
      saved = saved || { tabs: [], width: 0, hidden: false };
      _mergeDocumentArrivals(saved, restoringArrivals);
    }
    if (!saved || !_canDockRight()) {
      if (!saved) _dockRestoreCheckedKey = contextKey;
      if (saved && !_canDockRight()) _dockRestoreDeferred = true;
      _mountBlockTabs();
      if (_dockTabs.length === 0 && _dockOverlay && !_dockHidden) _destroyDock(true);
      return Promise.resolve(false);
    }

    var localPrefs = _loadPrefs(contextKey);
    if (localPrefs) {
      if (typeof localPrefs.hidden === 'boolean') saved.hidden = localPrefs.hidden;
      if (Number(localPrefs.width) > 0) saved.width = Number(localPrefs.width);
    }

    _restoringDock = true;
    _persistenceSuspended = true;
    _restoringHidden = saved.hidden;
    _savedTabOrder = saved.order || saved.tabs.map(function (t) { return 'file:' + t.path; });
    // The terminal measures itself next, and its tabs take a while to load. Holding
    // the space now means it attaches at the final size, not once more when they arrive.
    if (saved.hidden) {
      if (_dockOverlay && _dockOverlay.isConnected) {
        _dockOverlay.remove();
        document.body.classList.remove('fp-side-open');
        _syncDockOpenWidth(0);
      }
    } else {
      _reserveDockSpace(saved.width, saved.ratio, saved.ratioForWidth);
    }

    var eagerLoaded = false;
    var primaryIndex = 0;
    if (!saved.activeBlock && saved.tabs.length > 0) {
      var foundIdx = saved.tabs.findIndex(function (t) { return t.path === saved.activePath; });
      if (foundIdx >= 0) primaryIndex = foundIdx;
    }
    var candidates = saved.activeBlock
      ? []
      : [saved.tabs[primaryIndex]].concat(saved.tabs.filter(function (_t, i) { return i !== primaryIndex; }));
    var missingPaths = {};
    var chain = Promise.resolve();
    candidates.forEach(function (tab) {
      chain = chain.then(function () {
        if (eagerLoaded || !_isDockContextCurrent(contextKey, generation)) return false;
        var pending = openFile(tab.path, tab.paneId, { restoring: true,
          markdownFragment: tab.fragment,
          source: tab.source || { serverId: contextKey.split('\u0000')[0], paneId: tab.paneId } });
        var restoringOverlay = _overlay;
        return pending
          .then(function (opened) {
            if (!_isDockContextCurrent(contextKey, generation)) {
              if (restoringOverlay && restoringOverlay.isConnected && restoringOverlay.classList.contains('fp-restoring')) {
                if (_overlay === restoringOverlay) close();
                else {
                  _disposePreview(restoringOverlay);
                  restoringOverlay.remove();
                }
              }
              return;
            }
            if (opened === true) {
              eagerLoaded = true;
              _dockCurrentPreview();
              var restored = _activeDockTab();
              restored.unread = tab.unread;
              restored.automatic = tab.automatic;
              restored.fragment = tab.fragment;
              if (tab.scroll) {
                restored.scrollState = _deserializeScrollState(tab.scroll);
                if (restored.scrollState) _restorePreviewScroll(restored.modal.querySelector('.fp-body'), restored.scrollState);
              }
              _queuedDockDocuments[contextKey] = (_queuedDockDocuments[contextKey] || []).filter(function (item) {
                return item.path !== tab.path || restoringArrivals.indexOf(item) < 0;
              });
              return;
            }
            if (opened === false) missingPaths[tab.path] = true;
            if (_placement !== 'side' && _overlay === restoringOverlay) close();
            else if (restoringOverlay && restoringOverlay.isConnected && restoringOverlay.classList.contains('fp-restoring')) {
              _disposePreview(restoringOverlay);
              restoringOverlay.remove();
            }
          });
      });
    });

    var restoreAborted = false;
    _restoreContextKey = contextKey;
    _restorePromise = chain.then(function () {
      if (!_isDockContextCurrent(contextKey, generation)) return false;
      saved.tabs.forEach(function (tab) {
        if (missingPaths[tab.path] || _findFileTab(tab.path)) return;
        _dockTabs.push(_createDeferredFileTab(tab, contextKey));
        _queuedDockDocuments[contextKey] = (_queuedDockDocuments[contextKey] || []).filter(function (item) {
          return item.path !== tab.path || restoringArrivals.indexOf(item) < 0;
        });
      });
      if (_dockTabs.length === 0) {
        var allConfirmedMissing = saved.tabs.length > 0 && saved.tabs.every(function (t) { return !!missingPaths[t.path]; });
        if (!allConfirmedMissing) restoreAborted = true;
        _destroyDock(!allConfirmedMissing);
        return false;
      }
      _applySavedTabOrder();
      var active = null;
      for (var i = 0; i < _dockTabs.length; i++) {
        if (_dockTabs[i].path === saved.activePath) { active = _dockTabs[i]; break; }
      }
      if (_dockOverlay) _dockOverlay.classList.remove('fp-restoring');
      _activeDockTabId = (active || _dockTabs[0]).id;
      var hasPendingBlock = !!(saved.activeBlock && _blockTabs.some(function (b) { return b.persistKey === saved.activeBlock; }));
      if (saved.hidden) {
        _hideDock(false);
      } else if (!hasPendingBlock) {
        _showDock();
      }
      return true;
    }).catch(function () {
      restoreAborted = true;
      if (_isDockContextCurrent(contextKey, generation)) _destroyDock(true);
      return false;
    }).finally(function () {
      if (!_isDockContextCurrent(contextKey, generation)) return;
      _restoringDock = false;
      _restoringHidden = false;
      _persistenceSuspended = false;
      _restorePromise = null;
      _restoreContextKey = null;
      if (_dockOverlay) _dockOverlay.classList.remove('fp-restoring');
      if (restoreAborted) {
        _dockRestoreDeferred = true;
        _mountBlockTabs();
        return;
      }
      _dockRestoreDeferred = false;
      _pendingBlockKey = _pendingBlockKey || saved.activeBlock || null;
      _mountBlockTabs();
      var currentActive = _activeDockTab();
      if (currentActive && currentActive.deferred && !_dockHidden) {
        _hydrateDeferredTab(currentActive);
      }
      _acknowledgeFilePreview();
      _persistDockState();
      _drainDocumentArrivals();
    });
    return _restorePromise;
  }

  // --- Lazy loading ---
  var _loaded = {};
  var SCRIPT_LOAD_TIMEOUT_MS = 10000;
  var CSS_LOAD_TIMEOUT_MS = 3000;
  var KATEX_LOAD_TIMEOUT_MS = 2500;

  function _loadScript(url, timeoutMs) {
    if (!url) return Promise.reject(new Error('Missing script URL'));
    if (_loaded[url]) return _loaded[url];
    var limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : SCRIPT_LOAD_TIMEOUT_MS;
    var p = new Promise(function (resolve, reject) {
      var done = false;
      var s = document.createElement('script');
      s.src = url;
      var timer = window.setTimeout(function () {
        if (done) return;
        done = true;
        s.onload = null;
        s.onerror = null;
        if (s.parentNode) s.parentNode.removeChild(s);
        reject(new Error('Timeout loading: ' + url));
      }, limit);
      s.onload = function () {
        if (done) return;
        done = true;
        s.onload = null;
        s.onerror = null;
        window.clearTimeout(timer);
        resolve();
      };
      s.onerror = function () {
        if (done) return;
        done = true;
        s.onload = null;
        s.onerror = null;
        window.clearTimeout(timer);
        if (s.parentNode) s.parentNode.removeChild(s);
        reject(new Error('Failed to load: ' + url));
      };
      document.head.appendChild(s);
    });
    _loaded[url] = p.catch(function (err) { delete _loaded[url]; throw err; });
    return _loaded[url];
  }

  function _loadScriptWithFallback(primaryUrl, fallbackUrl, timeoutMs) {
    if (!primaryUrl) return _loadScript(fallbackUrl, timeoutMs);
    return _loadScript(primaryUrl, timeoutMs).catch(function () {
      return _loadScript(fallbackUrl, timeoutMs);
    });
  }

  function _loadCSS(url, timeoutMs) {
    if (!url) return Promise.resolve();
    if (_loaded[url]) return _loaded[url];
    var limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : CSS_LOAD_TIMEOUT_MS;
    _loaded[url] = new Promise(function (resolve) {
      var done = false;
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      var timer = null;
      var finish = function () {
        if (done) return;
        done = true;
        link.onload = null;
        link.onerror = null;
        if (timer != null) {
          window.clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      link.onload = finish;
      link.onerror = finish;
      timer = window.setTimeout(finish, limit);
      document.head.appendChild(link);
    });
    return _loaded[url];
  }

  var CDN = {
    hljs: 'https://unpkg.com/@highlightjs/cdn-assets@11.11.1/highlight.min.js',
    hljsCss: 'https://unpkg.com/@highlightjs/cdn-assets@11.11.1/styles/github-dark.min.css',
    markdownIt: 'https://unpkg.com/markdown-it@14.1.0/dist/markdown-it.min.js',
    katexCss: 'https://unpkg.com/katex@0.16.21/dist/katex.min.css',
    katexJs: 'https://unpkg.com/katex@0.16.21/dist/katex.min.js',
    markdownItKatex: 'https://unpkg.com/@iktakahiro/markdown-it-katex@4.0.1/dist/markdown-it-katex.min.js',
    mermaid: 'https://unpkg.com/mermaid@11.17.2/dist/mermaid.min.js',
    exceljs: 'https://unpkg.com/exceljs@4.4.0/dist/exceljs.min.js',
  };

  // --- Modal ---

  function _createModal(title) {
    if (_shareDialogClose) _shareDialogClose();
    var opener = document.activeElement;
    if (!_overlay || _placement === 'side' || !_overlay.contains(opener)) _modalReturnFocus = opener;
    _closeActionMenu();
    _stopAutoRefresh();
    if (typeof document.__fpActiveSvgDialogClose === 'function') document.__fpActiveSvgDialogClose();
    if (typeof document.__fpActiveMermaidDialogClose === 'function') document.__fpActiveMermaidDialogClose();
    if (_placement === 'side') {
      _pauseVideos(_overlay);
      _disposeXlsxPopovers(_overlay);
      _saveActiveDockTab();
    } else if (_overlay) {
      _pauseVideos(_overlay);
      _disposePreview(_overlay);
      _overlay.remove();
    }
    _maximized = false;
    _placement = 'modal';

    _overlay = document.createElement('div');
    _overlay.className = 'fp-overlay' + (_restoringDock || _quietOpen ? ' fp-restoring' : '');
    _overlay.addEventListener('click', function (e) {
      if (e.target === _overlay) close();
    });

    var modal = document.createElement('div');
    modal.className = 'fp-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '文件预览：' + title);
    modal.setAttribute('aria-modal', 'true');

    var header = document.createElement('div');
    header.className = 'fp-header';

    var titleEl = document.createElement('span');
    titleEl.className = 'fp-title';
    titleEl.textContent = title;
    titleEl.title = title;

    var actions = document.createElement('div');
    actions.className = 'fp-actions';

    var btnBack = _btn('', '返回上级目录', function () {
      // On a phone, this is the reader's back affordance. Directories have
      // their own breadcrumb/up row; leaving them returns to the workspace.
      if (_isMobileReader() && (!_dirContext || (_currentFile && _currentFile.isDirectory))) {
        close();
        return;
      }
      if (_dirContext) {
        var parent = _dirContext;
        _dirContext = null;
        openFile(parent, _currentPaneId, { source: _currentSource });
      }
    });
    btnBack.className += ' fp-btn-back';
    _setSvgIcon(btnBack, '<path d="m15 18-6-6 6-6"/><path d="M9 12h10"/>');
    var backLabel = document.createElement('span');
    backLabel.className = 'fp-back-label';
    backLabel.textContent = '返回';
    btnBack.appendChild(backLabel);

    var btnMaximize = _btn('', '最大化预览', function () {
      _maximized = !_maximized;
      modal.classList.toggle('fp-maximized', _maximized);
      _overlay.classList.toggle('fp-side-maximized', _maximized && _placement === 'side');
      _syncMaximizeButton();
    });
    btnMaximize.className += ' fp-btn-maximize';
    _maximizeButton = btnMaximize;
    var btnPlacement = _btn('', '\u5728\u53F3\u4FA7\u5206\u680F\u6253\u5F00', function () {
      if (_placement === 'side') _hideDock();
      else _dockCurrentPreview();
    });
    btnPlacement.className += ' fp-btn-placement';
    var btnRefresh = _btn('', '刷新预览', function () { _refreshCurrent(true).finally(_syncAutoRefresh); });
    _setSvgIcon(btnRefresh,
      '<path d="M20 6v5h-5"/><path d="M4 18v-5h5"/>'
      + '<path d="M6.1 9a7 7 0 0 1 11.5-2.6L20 9"/>'
      + '<path d="m4 15 2.4 2.6A7 7 0 0 0 17.9 15"/>');
    btnRefresh.className += ' fp-btn-refresh is-live';
    btnRefresh.title = '刷新预览（每 1.5 秒自动检查）';
    _refreshButton = btnRefresh;
    _placementButton = btnPlacement;
    var btnNewTab = _btn('', '在新标签页打开', function () { _openNewTab(); });
    _setSvgIcon(btnNewTab,
      '<path d="M15 3h6v6"/><path d="m10 14 11-11"/>'
      + '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>');
    btnNewTab.className += ' fp-btn-file-only fp-btn-newtab';
    var btnShare = _btn('', '\u751F\u6210\u5185\u7F51\u5206\u4EAB\u94FE\u63A5', function () { _openShareDialog(); });
    _setSvgIcon(btnShare,
      '<path d="M10 13a5 5 0 0 0 7.54.54l2-2a5 5 0 0 0-7.07-7.07l-1.15 1.15"/>'
      + '<path d="M14 11a5 5 0 0 0-7.54-.54l-2 2a5 5 0 0 0 7.07 7.07l1.14-1.14"/>');
    btnShare.className += ' fp-btn-file-only';
    var copyItems = [
        { label: '带格式复制',
          icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>'
            + '<path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>',
          run: _copyRendered },
        { label: '不带格式复制',
          icon: '<path d="M4 7V5a1 1 0 0 1 1-1h2"/><path d="M17 4h2a1 1 0 0 1 1 1v2"/>'
            + '<path d="M20 17v2a1 1 0 0 1-1 1h-2"/><path d="M7 20H5a1 1 0 0 1-1-1v-2"/>'
            + '<path d="M8 12h8"/>',
          run: _copyPlainText },
    ];
    var downloadItems = [
        { label: '下载原文件',
          icon: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>'
            + '<path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
          run: _download },
        { label: '导出渲染后的 HTML',
          icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>'
            + '<path d="M14 2v6h6"/><path d="M12 11v7"/><path d="m9 15 3 3 3-3"/>',
          run: _exportHtml },
    ];
    // Low-frequency commands keep their original listeners/state, but share
    // one visible menu. Flatten copy/download choices so no detached submenu
    // anchor can lose its position or keyboard focus.
    function buttonAction(button) {
      return { label: button.getAttribute('aria-label'),
        icon: button.querySelector('svg').innerHTML,
        run: function () { button.click(); } };
    }
    var btnMore = _menuBtn('更多文件操作', '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>', function () {
      var items = _isMobileReader() ? [] : [buttonAction(btnMaximize)];
      var hasBlockItems = false;
      if (window.Blocks && _currentFile) {
        var blockBody = _overlay && _overlay.querySelector('.fp-body');
        var blockActions = window.Blocks.previewActions(_currentFile, {
          body: blockBody,
          paneId: _currentPaneId,
          refresh: function () { return _refreshCurrent(true); },
        });
        if (blockActions && blockActions.length) {
          hasBlockItems = true;
          items = items.concat(blockActions);
        }
      }
      if (_currentFile && !_currentFile.isDirectory) {
        var html = modal.querySelector('.fp-html-wrap');
        if (html) items.push({
          label: html.getAttribute('data-source-visible') === 'true' ? '查看预览' : '查看源码',
          icon: '<path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/><path d="m14 4-4 16"/>',
          run: function () { html.__fpToggleSource(); },
        });
        if (hasBlockItems) items.push({ divider: true });
        if (_nativeBrowserHandler()) {
          items.push({
            label: '在浏览器中打开',
            icon: btnNewTab.querySelector('svg').innerHTML,
            run: function () { _openNewTab(); },
          });
        } else {
          items.push(buttonAction(btnNewTab));
        }
        items = items.concat(copyItems, [buttonAction(btnShare)]);
        if (hasBlockItems) items.push({ divider: true });
        items = items.concat(downloadItems);
      }
      if (_isMobileReader()) items.push(buttonAction(btnClose));
      return items;
    });
    btnMore.className += ' fp-btn-more';
    var moreLabel = document.createElement('span');
    moreLabel.textContent = '更多';
    btnMore.appendChild(moreLabel);
    var btnClose = _btn('', '关闭预览', close);
    _setSvgIcon(btnClose, '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');
    btnClose.className += ' fp-btn-close';

    actions.appendChild(btnRefresh);
    actions.appendChild(btnPlacement);
    actions.appendChild(btnMore);
    actions.appendChild(btnClose);
    header.appendChild(btnBack);
    header.appendChild(titleEl);
    header.appendChild(actions);

    var body = document.createElement('div');
    body.className = 'fp-body';
    body.innerHTML = '<div class="fp-loading" role="status">正在读取文件\u2026</div>';

    modal.appendChild(header);
    modal.appendChild(body);
    _overlay.appendChild(modal);
    document.body.appendChild(_overlay);
    _setPreviewTitle(title);
    _syncPlacementButton();
    _syncMaximizeButton();

    if (!_quietOpen) (_isMobileReader() ? btnBack : btnClose).focus();
    _overlay.addEventListener('keydown', function (e) {
      if (window.CommandPalette && window.CommandPalette.isOpen && window.CommandPalette.isOpen()) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (_isActiveEditorTarget(e.target, _overlay)) return;
        e.preventDefault(); close(); e.stopPropagation();
      }
      if (e.key === 'Tab') {
        var focusable = Array.prototype.filter.call(modal.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'), function (el) {
          return !el.disabled && el.tabIndex >= 0 && !el.closest('[hidden], [inert]')
            && window.getComputedStyle(el).display !== 'none' && window.getComputedStyle(el).visibility !== 'hidden';
        });
        if (focusable.length === 0) return;
        var first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });

    return body;
  }

  function _btn(text, label, onclick) {
    var b = document.createElement('button');
    b.className = 'fp-btn';
    b.type = 'button';
    b.textContent = text;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', onclick);
    return b;
  }

  // Toolbar button that toggles an action menu. The ARIA menu-button contract
  // is declared up front so aria-expanded is meaningful before the first open.
  function _menuBtn(label, iconPaths, items) {
    var b = _btn('', label, function () { _openActionMenu(b, typeof items === 'function' ? items() : items); });
    _setSvgIcon(b, iconPaths);
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    return b;
  }

  function _setSvgIcon(button, paths) {
    button.classList.add('fp-btn-svg');
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"'
      + ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
      + ' aria-hidden="true" focusable="false">' + paths + '</svg>';
  }

  // One shared anchored popup for the toolbar's menu buttons. It lives on
  // document.body rather than inside the header because .fp-modal clips
  // overflow, and only one menu is ever open at a time.
  function _closeActionMenu() {
    var menu = _actionMenu;
    if (!menu) return;
    _actionMenu = null;
    document.removeEventListener('mousedown', menu.onOutside, true);
    document.removeEventListener('keydown', menu.onKeydown, true);
    window.removeEventListener('resize', menu.onDismiss);
    menu.el.remove();
    if (menu.scrim) menu.scrim.remove();
    menu.anchor.classList.remove('is-active');
    menu.anchor.setAttribute('aria-expanded', 'false');
  }

  // items: [{ label, hint, icon, disabled, run }]. `icon` is trusted SVG
  // markup from this file; label/hint are rendered as text.
  function _openActionMenu(anchor, items) {
    if (_actionMenu && _actionMenu.anchor === anchor) { _closeActionMenu(); return; }
    _closeActionMenu();

    var el = document.createElement('div');
    el.className = 'fp-menu';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', anchor.getAttribute('aria-label') || '文件操作');

    items.forEach(function (item) {
      if (!item) return;
      if (item.divider) {
        var sep = document.createElement('div');
        sep.className = 'fp-menu-sep';
        sep.setAttribute('role', 'separator');
        el.appendChild(sep);
        return;
      }
      if (item.kind === 'segmented' && Array.isArray(item.options)) {
        var segRow = document.createElement('div');
        segRow.className = 'fp-menu-seg-row';
        if (item.label) {
          var segLbl = document.createElement('span');
          segLbl.className = 'fp-menu-seg-label';
          segLbl.textContent = item.label;
          segRow.appendChild(segLbl);
        }
        var segGrp = document.createElement('div');
        segGrp.className = 'fp-menu-seg-group';
        segGrp.setAttribute('role', 'group');
        item.options.forEach(function (opt) {
          var optBtn = document.createElement('button');
          optBtn.type = 'button';
          optBtn.className = 'fp-menu-seg-btn' + (opt.active ? ' is-active' : '');
          optBtn.textContent = opt.label;
          optBtn.setAttribute('aria-pressed', opt.active ? 'true' : 'false');
          optBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            if (typeof opt.run === 'function') opt.run();
            segGrp.querySelectorAll('.fp-menu-seg-btn').forEach(function (b) {
              var active = b === optBtn;
              b.classList.toggle('is-active', active);
              b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
          });
          segGrp.appendChild(optBtn);
        });
        segRow.appendChild(segGrp);
        el.appendChild(segRow);
        return;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-menu-item';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('aria-label', item.label);
      if (item.icon) {
        var iconMarkup = String(item.icon);
        if (iconMarkup.indexOf('<') < 0) {
          if (window.Blocks && window.Blocks.ui && typeof window.Blocks.ui.iconPaths === 'function') {
            iconMarkup = window.Blocks.ui.iconPaths(iconMarkup) || '';
          } else if (window.Blocks && typeof window.Blocks.icon === 'function') {
            iconMarkup = window.Blocks.icon(iconMarkup) || '';
          } else {
            iconMarkup = '';
          }
        }
        if (iconMarkup.indexOf('<') >= 0) {
          var icon = document.createElement('span');
          icon.className = 'fp-menu-icon';
          if (/^\s*<svg\b/i.test(iconMarkup)) {
            icon.innerHTML = iconMarkup;
          } else {
            icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"'
              + ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
              + ' aria-hidden="true" focusable="false">' + iconMarkup + '</svg>';
          }
          btn.appendChild(icon);
        }
      }
      var text = document.createElement('span');
      text.className = 'fp-menu-text';
      var label = document.createElement('span');
      label.className = 'fp-menu-label';
      label.textContent = item.label;
      text.appendChild(label);
      if (item.hint) {
        var hint = document.createElement('span');
        hint.className = 'fp-menu-hint';
        hint.textContent = item.hint;
        text.appendChild(hint);
      }
      btn.appendChild(text);
      if (item.shortcut) {
        var kbd = document.createElement('kbd');
        kbd.className = 'fp-menu-kbd';
        kbd.textContent = item.shortcut;
        btn.appendChild(kbd);
      }
      if (item.disabled) {
        btn.disabled = true;
      } else {
        btn.addEventListener('click', function () { _closeActionMenu(); anchor.focus(); item.run(); });
      }
      el.appendChild(btn);
    });

    var scrim = null;
    if (_isMobileReader()) {
      scrim = document.createElement('button');
      scrim.type = 'button';
      scrim.className = 'fp-menu-scrim';
      scrim.setAttribute('aria-label', '关闭文件操作');
      scrim.addEventListener('click', function () { _closeActionMenu(); anchor.focus(); });
      document.body.appendChild(scrim);
    }
    document.body.appendChild(el);
    var rect = anchor.getBoundingClientRect();
    var width = el.offsetWidth, height = el.offsetHeight;
    var left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    var top = rect.bottom + 6;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';

    // The anchor is excluded so its own click handler performs the toggle
    // instead of the outside-mousedown closing it first.
    var onOutside = function (e) {
      if (e.target !== scrim && !el.contains(e.target) && !anchor.contains(e.target)) _closeActionMenu();
    };
    var onKeydown = function (e) {
      if (window.CommandPalette && window.CommandPalette.isOpen && window.CommandPalette.isOpen()) return;
      var buttons = Array.prototype.slice.call(el.querySelectorAll('.fp-menu-item:not([disabled])'));
      var index = buttons.indexOf(document.activeElement), next;
      if (e.key === 'ArrowDown') next = (index + 1) % buttons.length;
      else if (e.key === 'ArrowUp') next = (index + buttons.length - 1) % buttons.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = buttons.length - 1;
      else if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault(); e.stopPropagation();
        _closeActionMenu(); anchor.focus(); return;
      } else return;
      e.preventDefault(); e.stopPropagation();
      if (buttons[next]) buttons[next].focus();
    };
    var onDismiss = function () { _closeActionMenu(); };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKeydown, true);
    window.addEventListener('resize', onDismiss);

    _actionMenu = {
      el: el, anchor: anchor, scrim: scrim,
      onOutside: onOutside, onKeydown: onKeydown, onDismiss: onDismiss,
    };
    anchor.classList.add('is-active');
    anchor.setAttribute('aria-expanded', 'true');
    var first = el.querySelector('.fp-menu-item:not([disabled])');
    if (first) first.focus();
  }

  function _mermaidHex(value, fallback) {
    var color = String(value || '').trim();
    var shortHex = /^#([0-9a-f]{3})$/i.exec(color);
    if (shortHex) {
      return '#' + shortHex[1].split('').map(function (ch) { return ch + ch; }).join('');
    }
    if (/^#[0-9a-f]{6}$/i.test(color)) return color;
    var rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
    if (rgb) {
      return '#' + rgb.slice(1, 4).map(function (channel) {
        return Math.max(0, Math.min(255, Number(channel))).toString(16).padStart(2, '0');
      }).join('');
    }
    return fallback;
  }

  function _mermaidThemeValue(styles, name, fallback) {
    return _mermaidHex(styles.getPropertyValue(name), fallback);
  }

  function _isDarkMermaidColor(hex) {
    var value = parseInt(hex.slice(1), 16);
    var red = (value >> 16) & 255;
    var green = (value >> 8) & 255;
    var blue = value & 255;
    return (red * 299 + green * 587 + blue * 114) / 1000 < 128;
  }

  function _mermaidThemeConfig() {
    var styles = window.getComputedStyle(document.documentElement);
    var background = _mermaidThemeValue(styles, '--bg-primary', '#1a1b26');
    var deep = _mermaidThemeValue(styles, '--bg-deep', '#16161e');
    var card = _mermaidThemeValue(styles, '--bg-card', '#24283b');
    var hover = _mermaidThemeValue(styles, '--bg-hover', '#292e42');
    var border = _mermaidThemeValue(styles, '--border', '#3b4261');
    var subtleBorder = _mermaidThemeValue(styles, '--border-subtle', '#2f3450');
    var text = _mermaidThemeValue(styles, '--text-primary', '#c0caf5');
    var secondaryText = _mermaidThemeValue(styles, '--text-secondary', '#a9b1d6');
    var accent = _mermaidThemeValue(styles, '--accent-blue', '#7aa2f7');

    return {
      startOnLoad: false,
      theme: 'base',
      securityLevel: 'loose',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      themeVariables: {
        darkMode: _isDarkMermaidColor(background),
        background: background,
        primaryColor: card,
        primaryTextColor: text,
        primaryBorderColor: accent,
        secondaryColor: hover,
        secondaryTextColor: text,
        secondaryBorderColor: border,
        tertiaryColor: deep,
        tertiaryTextColor: text,
        tertiaryBorderColor: subtleBorder,
        lineColor: accent,
        textColor: text,
        mainBkg: card,
        nodeBorder: accent,
        clusterBkg: deep,
        clusterBorder: border,
        defaultLinkColor: accent,
        titleColor: text,
        edgeLabelBackground: background,
        nodeTextColor: text,
        noteBkgColor: hover,
        noteTextColor: text,
        noteBorderColor: border,
        actorBkg: card,
        actorBorder: accent,
        actorTextColor: text,
        signalColor: secondaryText,
        signalTextColor: text,
        labelBoxBkgColor: hover,
        labelBoxBorderColor: border,
        labelTextColor: text,
      },
      // Reserve vertical room below subgraph titles. Mermaid only sizes for a
      // single-line title, so a long wrapped title needs extra bottom room.
      flowchart: { subGraphTitleMargin: { top: 6, bottom: 24 } },
    };
  }

  function _initializeMermaidTheme() {
    window.mermaid.initialize(_mermaidThemeConfig());
  }

  function _mermaidContrast(first, second) {
    function luminance(color) {
      var channels = [1, 3, 5].map(function (offset) {
        var value = parseInt(color.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
      });
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    }
    var a = luminance(first), b = luminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  // Authored pastel fills bypass Mermaid's theme. Rebase them onto dark panel
  // surfaces while retaining their hue, then repair label/border contrast.
  // Inline SVG styles also survive the viewer and image export.
  function _adaptMermaidPalette(svg) {
    var styles = window.getComputedStyle(document.documentElement);
    var panel = _mermaidThemeValue(styles, '--bg-primary', '#1a1b26');
    var card = _mermaidThemeValue(styles, '--bg-card', '#24283b');
    var preferred = _mermaidThemeValue(styles, '--text-primary', '#c0caf5');
    var defaultClusterStroke = _mermaidThemeValue(styles, '--border', '#3b4261');
    var defaultNodeStroke = _mermaidThemeValue(styles, '--accent-blue', '#7aa2f7');
    var dark = _isDarkMermaidColor(panel);
    function solidColor(value) {
      var color = String(value || '').trim();
      var alpha = /^rgba\([^)]*,\s*([\d.]+)\s*\)$/i.exec(color);
      if (alpha && Number(alpha[1]) !== 1) return null;
      return _mermaidHex(color, null);
    }
    function channels(color) {
      return [1, 3, 5].map(function (offset) { return parseInt(color.slice(offset, offset + 2), 16); });
    }
    function mix(base, tint, amount) {
      var target = channels(tint);
      return '#' + channels(base).map(function (value, index) {
        return Math.round(value + (target[index] - value) * amount).toString(16).padStart(2, '0');
      }).join('');
    }
    function hueTint(fill, stroke) {
      // Pale fills often carry their useful hue in the stronger outline.
      var rgb = channels(fill);
      if (Math.max.apply(null, rgb) - Math.min.apply(null, rgb) < 24 && stroke) {
        var outline = channels(stroke);
        if (Math.max.apply(null, outline) - Math.min.apply(null, outline) >= 12) rgb = outline;
      }
      var low = Math.min.apply(null, rgb), range = Math.max.apply(null, rgb) - low;
      if (range < 12) return null;
      return '#' + rgb.map(function (value) {
        return Math.round(88 + (value - low) / range * 112).toString(16).padStart(2, '0');
      }).join('');
    }

    // Pass 1: collect all computed-style reads before writing any inline styles
    // or attributes, avoiding interleaved style recalculations across nodes.
    var shapeWrites = [];
    var styleWrites = [];
    var resolvedShapeBg = new Map();
    var resolvedTextColor = new Map();

    svg.querySelectorAll('g.cluster, g.node').forEach(function (group) {
      var shape = Array.prototype.find.call(group.children, function (child) {
        return child.matches('rect,circle,ellipse,polygon,path');
      });
      var label = group.querySelector(':scope > .cluster-label, :scope > .label');
      if (!shape || !label) return;
      var shapeStyle = window.getComputedStyle(shape);
      if ((shapeStyle.opacity && Number(shapeStyle.opacity) < 1)
        || (shapeStyle.fillOpacity && Number(shapeStyle.fillOpacity) < 1)) return;
      var background = solidColor(shapeStyle.fill || shape.getAttribute('fill'));
      if (!background) return;
      var cluster = group.classList.contains('cluster');
      var adapted = dark && !_isDarkMermaidColor(background);
      var nextFill = null;
      var nextStroke = null;
      if (adapted) {
        var stroke = solidColor(shapeStyle.stroke || shape.getAttribute('stroke'));
        var defaultStroke = cluster ? defaultClusterStroke : defaultNodeStroke;
        var tint = hueTint(background, stroke && stroke.toLowerCase() !== defaultStroke.toLowerCase() ? stroke : null);
        background = tint ? mix(cluster ? panel : card, tint, cluster ? 0.14 : 0.3) : (cluster ? panel : card);
        nextFill = background;
        if (stroke && _mermaidContrast(stroke, background) < 3) {
          var outline = [0.25, 0.5, 0.75, 1].map(function (amount) { return mix(stroke, preferred, amount); })
            .find(function (color) { return _mermaidContrast(color, background) >= 3; });
          if (outline) nextStroke = outline;
        }
      }
      resolvedShapeBg.set(shape, background);
      shapeWrites.push({
        shape: shape,
        fill: nextFill,
        stroke: nextStroke,
        surface: cluster ? 'group' : 'node',
      });
      label.querySelectorAll('*').forEach(function (element) {
        var isSvg = element.namespaceURI === 'http://www.w3.org/2000/svg';
        if (isSvg && !element.matches('text,tspan')) return;
        var property = isSvg ? 'fill' : 'color';
        var current = solidColor(window.getComputedStyle(element)[property]);
        if (current ? _mermaidContrast(current, background) >= 4.5 : !adapted) return;
        var replacement = [preferred, _contrastText(background), '#000000', '#ffffff'].find(function (color) {
          return _mermaidContrast(color, background) >= 4.5;
        });
        if (replacement) {
          styleWrites.push({ el: element, prop: property, value: replacement });
          resolvedTextColor.set(element, { prop: property, value: replacement });
        }
      });
    });

    // Enforce readable contrast on custom-styled flowchart nodes/clusters even in light mode.
    if (svg.getAttribute('aria-roledescription') && String(svg.getAttribute('aria-roledescription')).indexOf('flowchart') === 0) {
      svg.querySelectorAll('.node, .cluster').forEach(function (node) {
        var shape = node.classList.contains('cluster')
          ? node.querySelector('rect')
          : node.querySelector('.label-container:not(g), .label-container :not(g)');
        if (!shape) return;
        var bg = resolvedShapeBg.has(shape) ? resolvedShapeBg.get(shape) : null;
        if (!bg) {
          var st = window.getComputedStyle(shape);
          bg = solidColor(st.fill || shape.getAttribute('fill'));
          if (!bg || (st.fillOpacity && Number(st.fillOpacity) < 1) || (st.opacity && Number(st.opacity) < 1)) return;
        }
        var best = _mermaidContrast(preferred, bg) >= _mermaidContrast(panel, bg)
          ? { color: preferred, ratio: _mermaidContrast(preferred, bg) }
          : { color: panel, ratio: _mermaidContrast(panel, bg) };
        node.querySelectorAll('text, tspan, .nodeLabel, .nodeLabel *').forEach(function (el) {
          if (el.closest('.node, .cluster') !== node) return;
          var isSvg = el.localName === 'text' || el.localName === 'tspan';
          var prop = isSvg ? 'fill' : 'color';
          var lst = window.getComputedStyle(el);
          if (!isSvg && solidColor(lst.backgroundColor) !== null) return;
          var planned = resolvedTextColor.get(el);
          var cur = (planned && planned.prop === prop) ? planned.value : solidColor(isSvg ? lst.fill : lst.color);
          var ratio = cur ? _mermaidContrast(cur, bg) : 0;
          if (ratio < 4.5 && best.ratio > ratio) {
            styleWrites.push({ el: el, prop: prop, value: best.color });
            resolvedTextColor.set(el, { prop: prop, value: best.color });
          }
        });
      });
    }

    // Pass 2: apply all style and attribute writes in one batch.
    for (var s = 0; s < shapeWrites.length; s++) {
      var sw = shapeWrites[s];
      if (sw.fill) sw.shape.style.setProperty('fill', sw.fill, 'important');
      if (sw.stroke) sw.shape.style.setProperty('stroke', sw.stroke, 'important');
      // Apply glass styling only after repairing solid fills; authored
      // translucency and gradients keep their own appearance.
      sw.shape.setAttribute('data-fp-surface', sw.surface);
    }
    for (var w = 0; w < styleWrites.length; w++) {
      var tw = styleWrites[w];
      tw.el.style.setProperty(tw.prop, tw.value, 'important');
    }
  }

  // Turn Mermaid's responsive SVG into a readable, scrollable embed. Mermaid
  // emits width="100%" plus a max-width, which is useful for small diagrams but
  // makes a wide flowchart's labels unreadably tiny. Keep at least 75% of the
  // intrinsic SVG size and let the embed scroll horizontally instead.
  function _prepareMermaid(container) {
    var svg = container.querySelector('svg');
    if (!svg) return false;
    _adaptMermaidPalette(svg);
    var viewBox = (svg.getAttribute('viewBox') || '').trim().split(/[ ,]+/).map(Number);
    var width = viewBox.length === 4 && viewBox[2] > 0 ? viewBox[2]
      : parseFloat(svg.getAttribute('width')) || 800;
    var height = viewBox.length === 4 && viewBox[3] > 0 ? viewBox[3]
      : parseFloat(svg.getAttribute('height')) || 450;

    container.classList.add('fp-mermaid-embed');
    container.setAttribute('data-fp-width', String(width));
    container.setAttribute('data-fp-height', String(height));

    var scroll = document.createElement('div');
    scroll.className = 'fp-mermaid-scroll';
    scroll.setAttribute('aria-label', '\u53EF\u6EDA\u52A8\u7684 Mermaid \u56FE\u8868');
    var canvas = document.createElement('div');
    canvas.className = 'fp-mermaid-canvas';
    canvas.title = '\u70B9\u51FB\u653E\u5927\u67E5\u770B';
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.style.maxWidth = 'none';
    svg.style.height = 'auto';
    canvas.appendChild(svg);
    scroll.appendChild(canvas);

    var open = document.createElement('button');
    open.type = 'button';
    open.className = 'fp-mermaid-open';
    open.setAttribute('aria-label', '\u653E\u5927\u67E5\u770B Mermaid \u56FE\u8868');
    open.title = '\u653E\u5927\u67E5\u770B';
    open.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"'
      + ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
      + ' aria-hidden="true"><path d="M8 3H3v5"/><path d="M16 3h5v5"/>'
      + '<path d="M8 21H3v-5"/><path d="M16 21h5v-5"/></svg>';

    container.innerHTML = '';
    container.appendChild(scroll);
    container.appendChild(open);
    return true;
  }

  // Self-contained on purpose: its source is also embedded into exported/new-
  // tab HTML, so graph behavior stays the same outside the panel document.
  function _installMermaidInteractions(root) {
    var doc = root.nodeType === 9 ? root : root.ownerDocument;
    var win = doc.defaultView || window;
    var MIN_READABLE = 0.75, MIN_ZOOM = 0.2, MAX_ZOOM = 4;

    function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
    function wheelDeltaPx(delta, mode, pageHeight) {
      if (!delta) return 0;
      if (mode === 1) return delta * 16;
      if (mode === 2) return delta * (pageHeight || win.innerHeight || 600);
      return delta;
    }
    function canScrollVertically(el, dy) {
      if (!el || el.scrollHeight <= el.clientHeight + 1) return false;
      if (dy < 0) return el.scrollTop > 0;
      if (dy > 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      return false;
    }
    function findVerticalScroller(node, dy) {
      var cur = node && node.parentElement;
      while (cur && cur !== doc.documentElement && cur !== doc.body) {
        var oy = win.getComputedStyle(cur).overflowY;
        if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && canScrollVertically(cur, dy)) {
          return cur;
        }
        cur = cur.parentElement;
      }
      var rootScroller = doc.scrollingElement || doc.documentElement || doc.body;
      return canScrollVertically(rootScroller, dy) ? rootScroller : null;
    }
    function graphSize(embed) {
      return {
        width: parseFloat(embed.getAttribute('data-fp-width')) || 800,
        height: parseFloat(embed.getAttribute('data-fp-height')) || 450,
      };
    }
    function graphEmbeds(scope) {
      var list = Array.prototype.slice.call(scope.querySelectorAll('.fp-mermaid-embed'));
      if (scope.matches && scope.matches('.fp-mermaid-embed')) list.unshift(scope);
      return list;
    }
    function textButton(className, label, text) {
      var button = doc.createElement('button');
      button.type = 'button';
      button.className = 'fp-mermaid-tool ' + className;
      button.setAttribute('aria-label', label);
      button.title = label;
      button.textContent = text;
      return button;
    }
    function renderPng(svg, size) {
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = win.setTimeout(function () {
          finish(new Error('PNG 生成超时'));
        }, 10000);
        function finish(error, blob) {
          if (settled) return;
          settled = true;
          win.clearTimeout(timer);
          if (error) reject(error); else resolve(blob);
        }
        var copy = svg.cloneNode(true);
        var surfaces = copy.querySelectorAll('[data-fp-surface]');
        svg.querySelectorAll('[data-fp-surface]').forEach(function (surface, index) {
          surfaces[index].style.fillOpacity = win.getComputedStyle(surface).fillOpacity || '1';
        });
        copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        copy.setAttribute('width', String(size.width));
        copy.setAttribute('height', String(size.height));
        copy.style.width = size.width + 'px';
        copy.style.height = size.height + 'px';

        var svgText = new win.XMLSerializer().serializeToString(copy);
        var image = new win.Image();
        image.onerror = function () {
          finish(new Error('SVG 转换失败'));
        };
        image.onload = function () {
          try {
            var outputScale = Math.min(2, 8192 / Math.max(size.width, size.height));
            var canvas = doc.createElement('canvas');
            canvas.width = Math.max(1, Math.round(size.width * outputScale));
            canvas.height = Math.max(1, Math.round(size.height * outputScale));
            var context = canvas.getContext('2d');
            if (!context) { finish(new Error('浏览器不支持图片导出')); return; }
            context.fillStyle = win.getComputedStyle(doc.documentElement)
              .getPropertyValue('--bg-primary').trim() || '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            canvas.toBlob(function (blob) {
              finish(blob ? null : new Error('PNG 生成失败'), blob);
            }, 'image/png');
          } catch (error) {
            finish(error);
          }
        };
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
      });
    }
    function downloadPng(blob, filename) {
      var pngUrl = win.URL.createObjectURL(blob);
      var link = doc.createElement('a');
      link.href = pngUrl;
      link.download = filename;
      link.rel = 'noopener';
      doc.body.appendChild(link);
      link.click();
      link.remove();
      win.setTimeout(function () { win.URL.revokeObjectURL(pngUrl); }, 60000);
    }
    function copyPng(blobPromise) {
      var handlers = win.webkit && win.webkit.messageHandlers;
      // tmuxPanelClipboard: a native app from before the rename.
      var clipboard = handlers && (handlers.anymuxClipboard || handlers.tmuxPanelClipboard);
      if (clipboard) {
        return blobPromise.then(function (blob) {
          if (blob.size > 16 * 1024 * 1024) throw new Error('图片超过 16 MB');
          return new Promise(function (resolve, reject) {
            var reader = new win.FileReader();
            reader.onerror = function () { reject(new Error('读取 PNG 失败')); };
            reader.onload = function () {
              var result = String(reader.result || '');
              var comma = result.indexOf(',');
              if (comma < 0) { reject(new Error('PNG 编码失败')); return; }
              clipboard.postMessage({ pngBase64: result.slice(comma + 1) });
              resolve();
            };
            reader.readAsDataURL(blob);
          });
        });
      }
      if (win.navigator.clipboard && typeof win.navigator.clipboard.write === 'function'
          && typeof win.ClipboardItem === 'function') {
        return win.navigator.clipboard.write([
          new win.ClipboardItem({ 'image/png': blobPromise }),
        ]);
      }
      return Promise.reject(new Error('当前环境不支持图片剪贴板'));
    }

    graphEmbeds(root).forEach(function (embed) {
      if (embed.__fpMermaidBound) return;
      embed.__fpMermaidBound = true;
      var scroll = embed.querySelector('.fp-mermaid-scroll');
      var canvas = embed.querySelector('.fp-mermaid-canvas');
      var sourceSvg = embed.querySelector('svg');
      var openButton = embed.querySelector('.fp-mermaid-open');
      if (!scroll || !canvas || !sourceSvg || !openButton) return;
      var size = graphSize(embed);
      var observer = null;

      function layoutInline() {
        var available = (scroll.clientWidth || embed.clientWidth || win.innerWidth || size.width) - 32;
        var fit = available > 0 ? available / size.width : 1;
        var scale = fit >= MIN_READABLE ? Math.min(1, fit) : MIN_READABLE;
        sourceSvg.style.width = Math.round(size.width * scale) + 'px';
        sourceSvg.style.height = Math.round(size.height * scale) + 'px';
        embed.setAttribute('data-fp-scale', String(scale));
        embed.classList.toggle('is-wide', scale === MIN_READABLE && fit < MIN_READABLE);
      }

      function openViewer() {
        if (doc.__fpActiveMermaidDialogClose) doc.__fpActiveMermaidDialogClose();
        var opener = doc.activeElement;
        var overlay = doc.createElement('div');
        overlay.className = 'fp-mermaid-dialog';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', 'Mermaid \u56FE\u8868\u67E5\u770B\u5668');

        var panel = doc.createElement('div');
        panel.className = 'fp-mermaid-dialog-panel';
        var header = doc.createElement('div');
        header.className = 'fp-mermaid-dialog-header';
        var title = doc.createElement('strong');
        title.className = 'fp-mermaid-dialog-title';
        title.textContent = 'Mermaid \u56FE\u8868';
        var tools = doc.createElement('div');
        tools.className = 'fp-mermaid-dialog-tools';
        tools.setAttribute('role', 'toolbar');
        tools.setAttribute('aria-label', '\u56FE\u8868\u5DE5\u5177');
        var minus = textButton('fp-mermaid-zoom-out', '\u7F29\u5C0F\u56FE\u8868', '\u2212');
        var percent = textButton('fp-mermaid-percent', '\u5F53\u524D\u7F29\u653E\u6BD4\u4F8B', '100%');
        percent.disabled = true;
        var plus = textButton('fp-mermaid-zoom-in', '\u653E\u5927\u56FE\u8868', '+');
        var fitButton = textButton('fp-mermaid-fit', '\u9002\u5E94\u7A97\u53E3', '\u9002\u5E94');
        var actual = textButton('fp-mermaid-actual', '\u6062\u590D 100%', '1:1');
        var exportButton = textButton('fp-mermaid-export', '\u4E0B\u8F7D PNG \u56FE\u7247', '\u4E0B\u8F7D');
        var copyButton = textButton('fp-mermaid-copy', '\u590D\u5236 PNG \u5230\u526A\u8D34\u677F', '\u590D\u5236');
        var fullscreen = textButton('fp-mermaid-fullscreen', '\u5168\u5C4F\u67E5\u770B', '\u5168\u5C4F');
        var closeButton = textButton('fp-mermaid-close', '\u5173\u95ED\u56FE\u8868\u67E5\u770B\u5668', '\u00D7');
        [minus, percent, plus, fitButton, actual, exportButton, copyButton, fullscreen]
          .forEach(function (button) { tools.appendChild(button); });
        header.appendChild(title);
        header.appendChild(tools);
        header.appendChild(closeButton);

        var viewport = doc.createElement('div');
        viewport.className = 'fp-mermaid-dialog-viewport';
        viewport.setAttribute('tabindex', '0');
        viewport.setAttribute('aria-label', '\u62D6\u52A8\u67E5\u770B\u56FE\u8868\uFF0CCtrl \u6216 Command \u52A0\u6EDA\u8F6E\u53EF\u7F29\u653E');
        var dialogCanvas = doc.createElement('div');
        dialogCanvas.className = 'fp-mermaid-dialog-canvas';
        var svg = sourceSvg.cloneNode(true);
        svg.style.maxWidth = 'none';
        svg.style.height = 'auto';
        dialogCanvas.appendChild(svg);
        viewport.appendChild(dialogCanvas);
        panel.appendChild(header);
        panel.appendChild(viewport);
        overlay.appendChild(panel);
        doc.body.appendChild(overlay);
        doc.body.classList.add('fp-mermaid-dialog-open');

        var scale = 1;
        var closed = false;
        var drag = null;

        function applyScale(next, anchorX, anchorY) {
          var oldWidth = Math.max(1, size.width * scale);
          var oldHeight = Math.max(1, size.height * scale);
          var viewWidth = viewport.clientWidth || win.innerWidth || 1200;
          var viewHeight = viewport.clientHeight || win.innerHeight || 760;
          var x = anchorX == null ? viewWidth / 2 : anchorX;
          var y = anchorY == null ? viewHeight / 2 : anchorY;
          var contentX = (viewport.scrollLeft + x) / oldWidth;
          var contentY = (viewport.scrollTop + y) / oldHeight;
          scale = clamp(next, MIN_ZOOM, MAX_ZOOM);
          var scaledWidth = Math.round(size.width * scale);
          var scaledHeight = Math.round(size.height * scale);
          svg.style.width = scaledWidth + 'px';
          svg.style.height = scaledHeight + 'px';
          dialogCanvas.style.width = Math.max(scaledWidth, viewWidth - 32) + 'px';
          dialogCanvas.style.height = Math.max(scaledHeight, viewHeight - 32) + 'px';
          percent.textContent = Math.round(scale * 100) + '%';
          viewport.scrollLeft = Math.max(0, contentX * scaledWidth - x);
          viewport.scrollTop = Math.max(0, contentY * scaledHeight - y);
        }

        function fitScale() {
          var viewWidth = viewport.clientWidth || win.innerWidth || 1200;
          var viewHeight = viewport.clientHeight || win.innerHeight || 760;
          return clamp(Math.min((viewWidth - 48) / size.width,
            (viewHeight - 48) / size.height), MIN_ZOOM, MAX_ZOOM);
        }
        function readableScale() { return Math.max(MIN_READABLE, Math.min(1, fitScale())); }
        function focusable() {
          return Array.prototype.filter.call(
            panel.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'),
            function (el) {
              if (el.disabled || el.tabIndex < 0) return false;
              var cs = win.getComputedStyle(el);
              return cs.display !== 'none' && cs.visibility !== 'hidden';
            }
          );
        }
        function onKey(e) {
          if (win.CommandPalette && win.CommandPalette.isOpen && win.CommandPalette.isOpen()) return;
          if (e.key === 'Escape' && !doc.fullscreenElement) {
            e.preventDefault();
            e.stopPropagation();
            closeViewer();
            return;
          }
          if (e.key === 'Tab') {
            var items = focusable();
            if (!items.length) return;
            var first = items[0], last = items[items.length - 1];
            if (e.shiftKey && (doc.activeElement === first || !panel.contains(doc.activeElement))) {
              e.preventDefault();
              e.stopPropagation();
              last.focus();
            } else if (!e.shiftKey && (doc.activeElement === last || !panel.contains(doc.activeElement))) {
              e.preventDefault();
              e.stopPropagation();
              first.focus();
            }
            return;
          }
          if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            if (e.key === '+' || e.key === '=') {
              e.preventDefault();
              e.stopPropagation();
              applyScale(scale * 1.2);
            } else if (e.key === '-' || e.key === '_') {
              e.preventDefault();
              e.stopPropagation();
              applyScale(scale / 1.2);
            } else if (e.key === '0') {
              e.preventDefault();
              e.stopPropagation();
              applyScale(1);
            }
          }
        }
        function onFullscreenChange() {
          fullscreen.textContent = doc.fullscreenElement === panel ? '\u9000\u51FA\u5168\u5C4F' : '\u5168\u5C4F';
          fullscreen.setAttribute('aria-label', doc.fullscreenElement === panel ? '\u9000\u51FA\u5168\u5C4F' : '\u5168\u5C4F\u67E5\u770B');
        }
        function stopDrag() {
          drag = null;
          viewport.classList.remove('is-dragging');
          win.removeEventListener('pointermove', onPointerMove);
          win.removeEventListener('pointerup', stopDrag);
          win.removeEventListener('pointercancel', stopDrag);
        }
        function onPointerMove(e) {
          if (!drag) return;
          viewport.scrollLeft = drag.left - (e.clientX - drag.x);
          viewport.scrollTop = drag.top - (e.clientY - drag.y);
        }
        function closeViewer() {
          if (closed) return;
          closed = true;
          stopDrag();
          doc.removeEventListener('keydown', onKey, true);
          doc.removeEventListener('fullscreenchange', onFullscreenChange);
          if (doc.fullscreenElement === panel && doc.exitFullscreen) {
            try { doc.exitFullscreen(); } catch (_) { /* best effort */ }
          }
          overlay.remove();
          if (doc.body && !doc.querySelector('.fp-mermaid-dialog, .fp-svg-dialog')) {
            doc.body.classList.remove('fp-mermaid-dialog-open');
          }
          embed.__fpMermaidClose = null;
          if (doc.__fpActiveMermaidDialogClose === closeViewer) doc.__fpActiveMermaidDialogClose = null;
          var restoreTarget = (opener && opener !== doc.body && opener.isConnected && !opener.disabled
            && typeof opener.focus === 'function')
            ? opener
            : (openButton && openButton.isConnected && !openButton.disabled
              && typeof openButton.focus === 'function' ? openButton : null);
          if (restoreTarget) restoreTarget.focus();
        }

        function notify(msg) {
          if (win.AppShell && typeof win.AppShell.toast === 'function') {
            win.AppShell.toast(msg);
          } else if (typeof win.showToast === 'function') {
            win.showToast(msg, 'error');
          } else if (typeof win.alert === 'function') {
            win.alert(msg);
          }
        }
        minus.addEventListener('click', function () { applyScale(scale / 1.2); });
        plus.addEventListener('click', function () { applyScale(scale * 1.2); });
        fitButton.addEventListener('click', function () { applyScale(fitScale()); });
        actual.addEventListener('click', function () { applyScale(1); });
        exportButton.addEventListener('click', function () {
          exportButton.disabled = true;
          exportButton.textContent = '\u4E0B\u8F7D\u4E2D\u2026';
          renderPng(sourceSvg, size)
            .then(function (blob) {
              downloadPng(blob,
                embed.getAttribute('data-fp-export-name') || 'mermaid-diagram.png');
            })
            .catch(function (err) {
              notify('\u4E0B\u8F7D\u5931\u8D25: ' + (err && err.message ? err.message : err));
            })
            .finally(function () {
              exportButton.disabled = false;
              exportButton.textContent = '\u4E0B\u8F7D';
            });
        });
        copyButton.addEventListener('click', function () {
          copyButton.disabled = true;
          copyButton.textContent = '\u590D\u5236\u4E2D\u2026';
          copyPng(renderPng(sourceSvg, size))
            .then(function () {
              copyButton.textContent = '\u5DF2\u590D\u5236';
              win.setTimeout(function () { copyButton.textContent = '\u590D\u5236'; }, 1200);
            })
            .catch(function (err) {
              copyButton.textContent = '\u590D\u5236';
              notify('\u590D\u5236\u5931\u8D25: ' + (err && err.message ? err.message : err));
            })
            .finally(function () { copyButton.disabled = false; });
        });
        fullscreen.addEventListener('click', function () {
          if (doc.fullscreenElement === panel) {
            if (doc.exitFullscreen) doc.exitFullscreen();
          } else if (panel.requestFullscreen) panel.requestFullscreen();
        });
        closeButton.addEventListener('click', closeViewer);
        overlay.addEventListener('click', function (e) { if (e.target === overlay) closeViewer(); });
        viewport.addEventListener('pointerdown', function (e) {
          if (e.button != null && e.button !== 0) return;
          drag = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
          viewport.classList.add('is-dragging');
          win.addEventListener('pointermove', onPointerMove);
          win.addEventListener('pointerup', stopDrag);
          win.addEventListener('pointercancel', stopDrag);
        });
        viewport.addEventListener('wheel', function (e) {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          var rect = viewport.getBoundingClientRect();
          applyScale(scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12),
            e.clientX - rect.left, e.clientY - rect.top);
        }, { passive: false });
        doc.addEventListener('keydown', onKey, true);
        doc.addEventListener('fullscreenchange', onFullscreenChange);
        doc.__fpActiveMermaidDialogClose = closeViewer;
        embed.__fpMermaidClose = closeViewer;
        applyScale(readableScale());
        closeButton.focus();
      }

      function openFromGraph(e) {
        if (e && e.target && e.target.closest && e.target.closest('a')) return;
        openViewer();
      }
      function onInlineWheel(e) {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (scroll.scrollWidth <= scroll.clientWidth + 1) return;
        var dx = wheelDeltaPx(e.deltaX || 0, e.deltaMode, scroll.clientWidth);
        var dy = wheelDeltaPx(e.deltaY || 0, e.deltaMode, win.innerHeight);
        if (!dy || Math.abs(dy) <= Math.abs(dx)) return;
        var target = findVerticalScroller(scroll, dy);
        if (!target) return;
        var step = wheelDeltaPx(e.deltaY || 0, e.deltaMode, target.clientHeight);
        e.preventDefault();
        target.scrollTop += step;
      }
      openButton.addEventListener('click', openViewer);
      canvas.addEventListener('click', openFromGraph);
      scroll.addEventListener('wheel', onInlineWheel, { passive: false });
      if (win.ResizeObserver) {
        observer = new win.ResizeObserver(layoutInline);
        observer.observe(scroll);
      }
      layoutInline();
      if (win.requestAnimationFrame) win.requestAnimationFrame(layoutInline);
      embed.__fpMermaidCleanup = function () {
        if (observer) observer.disconnect();
        if (embed.__fpMermaidClose) embed.__fpMermaidClose();
        openButton.removeEventListener('click', openViewer);
        canvas.removeEventListener('click', openFromGraph);
        scroll.removeEventListener('wheel', onInlineWheel);
        embed.__fpMermaidBound = false;
      };
    });
  }

  function _disposeMermaid(root) {
    if (!root || !root.querySelectorAll) return;
    var embeds = Array.prototype.slice.call(root.querySelectorAll('.fp-mermaid-embed'));
    if (root.matches && root.matches('.fp-mermaid-embed')) embeds.unshift(root);
    embeds.forEach(function (embed) {
      if (embed.__fpMermaidCleanup) embed.__fpMermaidCleanup();
    });
  }

  function _disposeXlsxPopovers(root) {
    if (!root) return;
    if (root.matches && root.matches('.fp-xlsx-wrap') && typeof root.__fpXlsxDispose === 'function') {
      root.__fpXlsxDispose();
    }
    if (root.querySelectorAll) {
      root.querySelectorAll('.fp-xlsx-wrap').forEach(function (wrap) {
        if (typeof wrap.__fpXlsxDispose === 'function') wrap.__fpXlsxDispose();
      });
    }
  }

  function _disposePreview(root) {
    if (typeof document !== 'undefined') {
      if ((!root || !(root.closest && root.closest('.fp-svg-dialog'))) && typeof document.__fpActiveSvgDialogClose === 'function') {
        document.__fpActiveSvgDialogClose();
      }
      if ((!root || !(root.closest && root.closest('.fp-mermaid-dialog'))) && typeof document.__fpActiveMermaidDialogClose === 'function') {
        document.__fpActiveMermaidDialogClose();
      }
    }
    _disposeMermaid(root);
    _disposeXlsxPopovers(root);
    if (!root) return;
    if (root.removeAttribute) root.removeAttribute('data-fp-parked');
    root.__fpRender = null;
    root.__fpMarkdownLive = false;
    root.__fpCodeLive = false;
    if (root.querySelectorAll) {
      root.querySelectorAll('.fp-md-editor').forEach(function (ed) {
        if (typeof ed.__fpEditorDispose === 'function') ed.__fpEditorDispose();
      });
    }
    if (root.matches && root.matches('.fp-md-editor') && typeof root.__fpEditorDispose === 'function') {
      root.__fpEditorDispose();
    }
    root.querySelectorAll('.fp-embedded').forEach(function (box) { box.__fpRender = null; });
    root.querySelectorAll('.fp-md-wrap').forEach(function (wrap) {
      wrap.__fpMarkdownLive = false;
      if (typeof wrap.__fpMarkdownDispose === 'function') wrap.__fpMarkdownDispose();
      if (Array.isArray(wrap.__fpSvgBlobUrls)) {
        wrap.__fpSvgBlobUrls.forEach(function (blobUrl) {
          if (window.URL && typeof window.URL.revokeObjectURL === 'function') {
            try { window.URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ }
          }
        });
        wrap.__fpSvgBlobUrls = null;
      }
    });
    if (root.matches && root.matches('.fp-md-wrap')) {
      if (typeof root.__fpMarkdownDispose === 'function') root.__fpMarkdownDispose();
      if (Array.isArray(root.__fpSvgBlobUrls)) {
        root.__fpSvgBlobUrls.forEach(function (blobUrl) {
          if (window.URL && typeof window.URL.revokeObjectURL === 'function') {
            try { window.URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ }
          }
        });
        root.__fpSvgBlobUrls = null;
      }
    }
    root.querySelectorAll('.fp-code-wrap').forEach(function (wrap) { wrap.__fpCodeLive = false; });
    root.querySelectorAll('.fp-image-wrap').forEach(function (wrap) {
      if (typeof wrap.__fpImageDispose === 'function') wrap.__fpImageDispose();
    });
    root.querySelectorAll('iframe[data-fp-blob-url]').forEach(function (frame) {
      window.URL.revokeObjectURL(frame.getAttribute('data-fp-blob-url'));
      frame.removeAttribute('data-fp-blob-url');
    });
  }

  function _syncMarkdownColorScheme(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var scheme = _isLightColorScheme() ? 'light' : 'dark';
    root.querySelectorAll('source[data-fp-color-scheme]').forEach(function (source) {
      var target = source.getAttribute('data-fp-color-scheme');
      source.setAttribute('media', target === scheme ? 'all' : 'not all');
    });
  }

  function _refreshMarkdownColorScheme() {
    _syncMarkdownColorScheme(document);
    if (_overlay && !document.contains(_overlay)) _syncMarkdownColorScheme(_overlay);
    _dockTabs.forEach(function (tab) {
      if (tab && tab.modal && !document.contains(tab.modal)) _syncMarkdownColorScheme(tab.modal);
    });
    _dockCache.forEach(function (entry) { entry.needsThemeSync = true; });
  }

  function _refreshPresentationTheme() {
    if (!window.PanelPresentation) return;
    // Inactive file tabs live off-DOM; load also syncs their eventual placement.
    window.PanelPresentation.sync(_overlay);
    _dockTabs.forEach(function (tab) {
      if (!_overlay || !_overlay.contains(tab.modal)) window.PanelPresentation.sync(tab.modal);
    });
    _dockCache.forEach(function (entry) { entry.needsThemeSync = true; });
  }

  function _refreshMermaidTheme() {
    _dockCache.forEach(function (entry) { entry.needsThemeSync = true; });
    if (!window.mermaid || typeof window.mermaid.render !== 'function') {
      return Promise.resolve([]);
    }
    var embeds = Array.prototype.slice.call(document.querySelectorAll('.fp-mermaid-embed'));
    if (embeds.length === 0) return Promise.resolve([]);

    var generation = ++_mermaidThemeGeneration;
    _initializeMermaidTheme();
    return Promise.all(embeds.map(function (container, i) {
      var code = container.__fpMermaidSource;
      if (!code) return Promise.resolve(null);
      var id = 'fp-mmd-theme-' + Date.now() + '-' + generation + '-' + i;
      return window.mermaid.render(id, code)
        .then(function (res) {
          if (generation !== _mermaidThemeGeneration || !container.isConnected) return null;
          _disposeMermaid(container);
          container.className = 'mermaid';
          container.removeAttribute('data-fp-width');
          container.removeAttribute('data-fp-height');
          container.innerHTML = res.svg;
          container.__fpMermaidSource = code;
          _prepareMermaid(container);
          _installMermaidInteractions(container);
          return container;
        })
        .catch(function () { return null; });
    }));
  }

  function _mermaidStandaloneScript() {
    return '<script>(' + _installMermaidInteractions.toString() + ')(document);<\/script>';
  }

  // Snapshot the theme vars the main window currently has applied (Theme.apply
  // writes these onto documentElement), so the standalone tab follows whatever
  // theme — including light themes — the user has switched to.
  function _rootVars() {
    var keys = ['--bg-primary', '--bg-secondary', '--bg-card', '--bg-deep', '--bg-hover', '--border-subtle',
      '--text-primary', '--text-secondary', '--text-muted', '--accent-blue', '--accent-red', '--accent-green', '--accent-yellow', '--accent-purple',
      '--fp-panel', '--fp-bg', '--fp-hover', '--fp-text', '--fp-muted', '--fp-accent', '--fp-line'];
    var rootStyles = window.getComputedStyle(document.documentElement);
    var cs = _overlay ? window.getComputedStyle(_overlay) : rootStyles;
    var out = ':root{';
    keys.forEach(function (k) {
      var v = (cs.getPropertyValue(k) || rootStyles.getPropertyValue(k) || '').trim();
      if (v) out += k + ':' + v + ';';
    });
    return out + '}';
  }

  // Inline theme so the standalone tab matches the in-modal preview (the new
  // document has none of the page's stylesheets). Mirrors the .fp-* rules in
  // public/css/style.css; keep them in sync.
  function _standaloneCss() {
    return [
      ':root{--fp-panel:var(--bg-card);--fp-bg:var(--bg-primary);--fp-hover:var(--bg-hover);--fp-text:var(--text-primary);--fp-muted:var(--text-secondary);--fp-accent:var(--accent-blue);--fp-line:var(--border-subtle);}',
      _rootVars(),
      'html,body{margin:0;background:var(--bg-card);color:var(--text-primary);',
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;}",
      '.fp-code-wrap,.fp-md-wrap{height:auto;min-height:100vh;box-sizing:border-box;}',
      ".fp-code-wrap pre{margin:0;padding:14px;font-size:0.82rem;line-height:1.5;font-family:'JetBrains Mono',monospace;tab-size:4;display:flex;align-items:flex-start;}",
      '.fp-code-wrap .fp-line-numbers{flex:0 0 auto;padding-right:14px;border-right:1px solid var(--border-subtle);margin-right:14px;text-align:right;color:var(--text-muted);user-select:none;white-space:pre;}',
      '.fp-code-wrap pre > code{flex:1 1 auto;min-width:0;white-space:pre;overflow-x:auto;}',
      '.fp-code-wrap pre > code.hljs{padding:0;}',
      '.fp-md-wrap{padding:20px 28px;font-size:0.9rem;line-height:1.7;color:var(--text-primary);}',
      '.fp-md-wrap h1,.fp-md-wrap h2,.fp-md-wrap h3{margin:1em 0 0.5em;}',
      '.fp-md-wrap h1{font-size:1.5rem;border-bottom:1px solid var(--border-subtle);padding-bottom:6px;}',
      '.fp-md-wrap h2{font-size:1.25rem;}.fp-md-wrap h3{font-size:1.1rem;}',
      '.fp-md-wrap pre{background:var(--bg-primary);border-radius:6px;padding:12px;overflow-x:auto;}',
      ".fp-md-wrap code{font-family:'JetBrains Mono',monospace;font-size:0.82rem;}",
      '.fp-md-wrap :not(pre) > code{background:var(--bg-primary);padding:2px 5px;border-radius:3px;}',
      '.fp-md-wrap img,.fp-md-wrap video{max-width:100%;height:auto;border-radius:6px;}.fp-md-wrap video{display:block;margin:12px 0;}',
      '.fp-standalone-image{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;}',
      '.fp-standalone-image img{display:block;max-width:100%;max-height:calc(100vh - 48px);width:auto;height:auto;object-fit:contain;}',
      '.fp-svg-embed{margin:1.2em 0;border:1px solid var(--fp-line);border-radius:10px;background:color-mix(in srgb,var(--fp-panel) 94%,var(--fp-bg));overflow:hidden;}',
      '.fp-svg-embed-stage{display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;}',
      '.fp-svg-embed-stage.is-light-canvas{background:#ffffff;}',
      '.fp-svg-embed-img{display:block;max-width:100%;height:auto;}',
      '.fp-svg-inline{display:inline-block;vertical-align:middle;max-width:100%;height:auto;}',
      '.fp-md-wrap table{border-collapse:collapse;width:100%;margin:1em 0;}',
      '.fp-md-wrap th,.fp-md-wrap td{border:1px solid var(--border-subtle);padding:6px 10px;text-align:left;}',
      '.fp-md-wrap th{background:var(--bg-primary);}',
      '.fp-md-wrap blockquote{border-left:3px solid var(--accent-blue);margin:1em 0;padding:4px 16px;color:var(--text-muted);}',
      '.fp-md-wrap a{color:var(--accent-blue);}',
      '.fp-md-wrap li.fp-task-item{list-style:none;}.fp-md-wrap li.fp-task-item>ul,.fp-md-wrap li.fp-task-item>ol{margin:.25em 0 .4em;padding-inline-start:1.8em;}.fp-md-wrap .fp-task-checkbox{width:1em;height:1em;margin:0 .48em 0 0;vertical-align:-.1em;accent-color:var(--accent-blue);}.fp-md-wrap .fp-task-checkbox:disabled{opacity:1;}',
      '.fp-md-wrap .fp-frontmatter{margin:0 0 1.2em;padding:10px 14px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-primary);font-size:0.84rem;}',
      '.fp-md-wrap .fp-fm-row{display:flex;gap:10px;padding:3px 0;align-items:baseline;}',
      '.fp-md-wrap .fp-fm-row+.fp-fm-row{border-top:1px solid var(--border-subtle);}',
      '.fp-md-wrap .fp-fm-key{flex:0 0 110px;color:var(--text-muted);font-weight:600;}',
      '.fp-md-wrap .fp-fm-val{flex:1 1 auto;min-width:0;word-break:break-word;}',
      '.fp-md-wrap mark.fp-hl{background:color-mix(in srgb,var(--accent-yellow) 28%,transparent);color:inherit;padding:0 2px;border-radius:2px;}',
      '.fp-md-wrap .fp-wikilink{color:var(--accent-blue);border-bottom:1px dashed var(--accent-blue);}',
      '.fp-md-wrap .fp-embed{color:var(--text-muted);font-style:italic;}',
      '.fp-md-wrap .fp-embed-icon{display:inline-block;vertical-align:-2px;margin-right:3px;}',
      '.fp-md-wrap .fp-embed-img{max-width:100%;border-radius:6px;}',
      '.fp-md-wrap .fp-tag{display:inline-block;background:var(--bg-primary);color:var(--accent-blue);font-size:0.78rem;padding:0 7px;border-radius:10px;border:1px solid var(--border-subtle);line-height:1.5;white-space:nowrap;}',
      '.fp-md-wrap .fp-callout{--co-color:var(--accent-blue);border:1px solid color-mix(in srgb,var(--co-color) 30%,var(--fp-line,var(--border-subtle)));border-radius:8px;margin:1em 0;padding:10px 16px;color:var(--text-primary);background:color-mix(in srgb,var(--co-color) 8%,transparent);}',
      '.fp-md-wrap .fp-callout>p:last-child{margin-bottom:0;}',
      '.fp-md-wrap .fp-callout-title{display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:6px;color:var(--co-color);}',
      '.fp-md-wrap .fp-callout-icon{flex:0 0 auto;display:inline-flex;align-items:center;}.fp-md-wrap .fp-callout-icon svg{width:15px;height:15px;}',
      '.fp-md-wrap .fp-callout-tip,.fp-md-wrap .fp-callout-hint,.fp-md-wrap .fp-callout-success,.fp-md-wrap .fp-callout-check,.fp-md-wrap .fp-callout-done{--co-color:var(--accent-green);}',
      '.fp-md-wrap .fp-callout-warning,.fp-md-wrap .fp-callout-attention{--co-color:var(--accent-yellow);}',
      '.fp-md-wrap .fp-callout-caution,.fp-md-wrap .fp-callout-danger,.fp-md-wrap .fp-callout-error,.fp-md-wrap .fp-callout-bug,.fp-md-wrap .fp-callout-failure,.fp-md-wrap .fp-callout-fail,.fp-md-wrap .fp-callout-missing{--co-color:var(--accent-red);}',
      '.fp-md-wrap .fp-callout-important,.fp-md-wrap .fp-callout-question,.fp-md-wrap .fp-callout-help,.fp-md-wrap .fp-callout-faq,.fp-md-wrap .fp-callout-example{--co-color:var(--accent-purple);}',
      '.fp-md-wrap .katex-display{overflow-x:auto;padding:4px 0;}',
      '.fp-md-wrap .fp-md-section:first-of-type>:first-child{margin-top:0;}',
      '.fp-mermaid-embed{position:relative;margin:1.2em 0;border:1px solid var(--border-subtle);border-radius:10px;background:var(--bg-primary);overflow:hidden;}',
      '.fp-mermaid-scroll{overflow-x:auto;overflow-y:hidden;padding:16px;overscroll-behavior-x:contain;overscroll-behavior-y:auto;}',
      '.fp-mermaid-canvas{display:flex;width:max-content;min-width:100%;justify-content:center;align-items:flex-start;cursor:zoom-in;}',
      '.fp-mermaid-embed svg{display:block;max-width:none!important;height:auto;flex:none;}',
      '.fp-mermaid-open{position:absolute;top:8px;right:8px;width:32px;height:32px;display:flex;align-items:center;justify-content:center;border:1px solid var(--border-subtle);border-radius:7px;background:var(--bg-card);color:var(--text-secondary);cursor:pointer;opacity:.72;}',
      '.fp-mermaid-open:hover{opacity:1;color:var(--text-primary);}.fp-mermaid-open svg{width:17px;height:17px;}',
      '.fp-mermaid-dialog{position:fixed;inset:0;z-index:12800;display:flex;align-items:center;justify-content:center;padding:2vh 2vw;background:rgba(0,0,0,.72);}',
      '.fp-mermaid-dialog-panel{width:96vw;height:94vh;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--border-subtle);border-radius:12px;background:var(--bg-card);box-shadow:0 24px 80px rgba(0,0,0,.58);}',
      '.fp-mermaid-dialog-panel:fullscreen{width:100vw;height:100vh;border:0;border-radius:0;}',
      '.fp-mermaid-dialog-header{display:flex;align-items:center;gap:14px;min-height:44px;padding:6px 10px 6px 16px;border-bottom:1px solid var(--border-subtle);background:var(--bg-primary);}',
      '.fp-mermaid-dialog-title{flex:1;min-width:0;font-size:.88rem;}.fp-mermaid-dialog-tools{display:flex;align-items:center;gap:4px;}',
      '.fp-mermaid-tool{height:28px;min-width:28px;padding:0 9px;border:1px solid var(--border-subtle);border-radius:6px;background:var(--bg-card);color:var(--text-secondary);cursor:pointer;font-size:.78rem;}',
      '.fp-mermaid-tool:hover{color:var(--text-primary);background:var(--bg-secondary);}.fp-mermaid-percent{min-width:54px;color:var(--text-primary);cursor:default;font-variant-numeric:tabular-nums;}',
      '.fp-mermaid-close{font-size:1.2rem;}.fp-mermaid-dialog-viewport{flex:1;overflow:auto;padding:16px;cursor:grab;outline:none;touch-action:none;background:var(--bg-primary);}',
      '.fp-mermaid-dialog-viewport.is-dragging{cursor:grabbing;user-select:none;}.fp-mermaid-dialog-canvas{display:flex;align-items:center;justify-content:center;min-width:100%;min-height:100%;}.fp-mermaid-dialog-canvas svg{display:block;max-width:none!important;flex:none;}',
      '.fp-xlsx-wrap{min-height:100vh;}',
      '.fp-xlsx-tabs{display:flex;gap:2px;padding:6px 8px 0;overflow-x:auto;border-bottom:1px solid var(--border-subtle);background:var(--bg-primary);position:sticky;top:0;}',
      '.fp-xlsx-tab{flex:0 0 auto;padding:5px 12px;border:1px solid var(--border-subtle);border-bottom:none;border-radius:6px 6px 0 0;cursor:pointer;background:transparent;color:var(--text-muted);font-size:0.82rem;white-space:nowrap;}',
      '.fp-xlsx-tab.active{color:var(--text-primary);background:var(--bg-card);}',
      '.fp-xlsx-pane{display:none;}.fp-xlsx-pane.active{display:block;}',
      '.fp-xlsx-table{border-collapse:collapse;font-size:0.82rem;background:var(--bg-card);color:var(--text-primary);}',
      '.fp-xlsx-table th,.fp-xlsx-table td{border:1px solid var(--border-subtle);padding:3px 8px;white-space:nowrap;max-width:480px;overflow:hidden;text-overflow:ellipsis;vertical-align:top;}',
      '.fp-xlsx-table thead th{position:sticky;top:0;z-index:2;background:var(--bg-primary);font-weight:600;text-align:left;}',
      '.fp-fs-btn{position:fixed;top:12px;right:12px;z-index:9999;width:34px;height:34px;',
      'display:flex;align-items:center;justify-content:center;font-size:16px;line-height:1;',
      'background:var(--bg-card);color:var(--text-primary);border:1px solid var(--border-subtle);',
      'border-radius:6px;cursor:pointer;opacity:0.5;transition:opacity 0.15s;}',
      '.fp-fs-btn:hover{opacity:1;}',
      ':fullscreen .fp-md-wrap,:fullscreen .fp-code-wrap{min-height:100vh;}',
      // Palette overrides mirror file-preview-workspace.css for portable snapshots.
      "html,body{background:var(--fp-panel);color:var(--fp-text);}",
      ".fp-md-wrap{background:transparent;color:var(--fp-text);}",
      ".fp-md-wrap :is(h1,h2,h3,h4,h5,h6){color:var(--fp-text);}",
      ".fp-md-wrap a{color:var(--fp-accent);}",
      ".fp-md-wrap pre{background:color-mix(in srgb,var(--fp-bg) 80%,var(--fp-panel));box-shadow:inset 0 0 0 1px var(--fp-line);}",
      ".fp-md-wrap :not(pre)>code{background:color-mix(in srgb,var(--fp-bg) 65%,var(--fp-panel));color:var(--fp-text);box-shadow:inset 0 0 0 1px var(--fp-line);}",
      ".fp-md-wrap th,.fp-md-wrap td{border-color:var(--fp-line);}",
      ".fp-md-wrap th{background:color-mix(in srgb,var(--fp-bg) 72%,var(--fp-panel));color:var(--fp-text);}",
      ".fp-md-wrap tbody tr:hover{background:color-mix(in srgb,var(--fp-hover) 35%,var(--fp-panel));}",
      ".fp-md-wrap blockquote{border-color:var(--fp-accent);color:color-mix(in srgb,var(--fp-text) 78%,var(--fp-muted));}",
      ".fp-code-wrap{background:var(--fp-panel);color:var(--fp-text);}",
      ".fp-code-wrap .fp-line-numbers{color:var(--fp-muted);border-color:var(--fp-line);}",
      ".fp-mermaid-dialog,",
      ":is(.fp-md-wrap, .fp-code-wrap) .hljs { background: transparent; color: var(--fp-text); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre :is(.hljs-comment, .hljs-quote, .hljs-code, .hljs-formula) { color: var(--fp-muted); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre :is(.hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-type, .hljs-built_in, .hljs-doctag) { color: var(--accent-purple, var(--fp-accent)); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre :is(.hljs-string, .hljs-regexp, .hljs-symbol, .hljs-bullet, .hljs-template-tag, .hljs-template-variable) { color: var(--accent-green, var(--fp-accent)); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre :is(.hljs-title, .hljs-section, .hljs-selector-id, .hljs-selector-class, .hljs-selector-pseudo, .hljs-name, .hljs-link, .hljs-meta) { color: var(--fp-accent); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre :is(.hljs-number, .hljs-attr, .hljs-attribute, .hljs-selector-attr, .hljs-variable, .hljs-params, .hljs-subst, .hljs-operator) { color: var(--fp-text); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre .hljs-addition { color: var(--accent-green, var(--fp-text)); background: color-mix(in srgb, var(--accent-green, var(--fp-text)) 12%, transparent); }",
      ":is(.fp-md-wrap, .fp-code-wrap) pre .hljs-deletion { color: var(--accent-red, var(--fp-text)); background: color-mix(in srgb, var(--accent-red, var(--fp-text)) 12%, transparent); }",
      ".fp-mermaid-embed { background: color-mix(in srgb, var(--fp-panel) 94%, var(--fp-bg)); border-color: var(--fp-line); }",
      ".fp-mermaid-dialog { background: color-mix(in srgb, var(--fp-bg) 70%, transparent); }",
      ".fp-mermaid-dialog-panel, .fp-mermaid-dialog-header { background: var(--fp-panel); border-color: var(--fp-line); }",
      ".fp-mermaid-dialog-viewport { background: color-mix(in srgb, var(--fp-panel) 88%, var(--fp-bg)); }",
      ".fp-mermaid-open, .fp-mermaid-tool { background: var(--fp-panel); color: var(--fp-muted); border-color: var(--fp-line); }",
      ".fp-mermaid-dialog-title, .fp-mermaid-percent, .fp-mermaid-close { color: var(--fp-text); }",
      ".fp-mermaid-open:hover, .fp-mermaid-tool:hover { background: var(--fp-hover); color: var(--fp-text); border-color: var(--fp-line); }",
      ".fp-mermaid-open:focus-visible, .fp-mermaid-tool:focus-visible { outline-color: var(--fp-accent); }",
      ".fp-mermaid-dialog-viewport:focus-visible { box-shadow: inset 0 0 0 2px var(--fp-accent); }",
      ".fp-mermaid-close:hover { color: var(--accent-red); }",
      ".fp-md-wrap .fp-md-table-wrap{overflow-x:auto;margin:16px 0;}",
      ".fp-md-wrap details{border:1px solid var(--fp-line);border-radius:8px;padding:10px 14px;margin:14px 0;}",
      ".fp-md-wrap details>summary{cursor:pointer;font-weight:600;}",
      ".fp-md-wrap .fp-md-footnotes{margin-top:24px;padding-top:14px;border-top:1px solid var(--fp-line);font-size:0.9em;}",
      ".fp-md-wrap .fp-callout{border-radius:8px;padding:10px 14px;margin:14px 0;}",
      ".fp-md-wrap .fp-callout-title{display:flex;align-items:center;gap:8px;font-weight:600;}",
      ".fp-md-wrap center,.fp-md-wrap [align='center']{text-align:center;}",
      ".fp-md-wrap [align='right']{text-align:right;}.fp-md-wrap [align='left']{text-align:left;}.fp-md-wrap [align='justify']{text-align:justify;}",
      ".fp-md-wrap :is(th,td)[align='center']{text-align:center;}.fp-md-wrap :is(th,td)[align='right']{text-align:right;}",
      ".fp-md-wrap :is(th,td)[valign='middle'],.fp-md-wrap tr[valign='middle']>:is(th,td){vertical-align:middle;}",
      ".fp-md-wrap :is(th,td)[valign='bottom'],.fp-md-wrap tr[valign='bottom']>:is(th,td){vertical-align:bottom;}",
      ".fp-md-wrap :is(th,td)[valign='top'],.fp-md-wrap tr[valign='top']>:is(th,td){vertical-align:top;}",
      ".fp-md-wrap :is(th,td)>:first-child{margin-top:0;}.fp-md-wrap :is(th,td)>:last-child{margin-bottom:0;}",
      ".fp-md-wrap img[valign='middle'],.fp-md-wrap img[align='middle']{vertical-align:middle;}",
      ".fp-md-wrap img[valign='top'],.fp-md-wrap img[align='top']{vertical-align:top;}",
      ".fp-md-wrap img[valign='bottom'],.fp-md-wrap img[align='bottom']{vertical-align:bottom;}",
      ".fp-md-wrap img[align='left']{float:left;margin:0 1em 0.5em 0;}.fp-md-wrap img[align='right']{float:right;margin:0 0 0.5em 1em;}",
      ".fp-md-wrap kbd{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;margin:2px 1px;font-family:'JetBrains Mono',ui-monospace,monospace;font-size:0.8em;line-height:1.35;vertical-align:middle;background:color-mix(in srgb,var(--fp-bg) 65%,var(--fp-panel));border:1px solid var(--fp-line);border-radius:6px;box-shadow:inset 0 -1px 0 var(--fp-line);}",
      ".fp-md-wrap kbd img{border-radius:2px;}.fp-md-wrap a>img{border-radius:3px;}",
      ".fp-md-wrap sub,.fp-md-wrap sup{font-size:0.78em;line-height:0;position:relative;vertical-align:baseline;}",
      ".fp-md-wrap sup{top:-0.45em;}.fp-md-wrap sub{bottom:-0.22em;}",
      ".fp-md-wrap small{font-size:0.86em;}.fp-md-wrap del,.fp-md-wrap s,.fp-md-wrap strike{text-decoration:line-through;opacity:0.78;}",
      ".fp-md-wrap abbr[title]{text-decoration:underline dotted;cursor:help;}",
      ".fp-md-wrap dl{margin:0.85em 0;}.fp-md-wrap dt{font-weight:600;margin-top:0.6em;}.fp-md-wrap dd{margin:0.2em 0 0.5em 1.5em;}",
      ".fp-md-wrap figure{margin:1em 0;}.fp-md-wrap figcaption{font-size:0.86em;color:var(--fp-muted);margin-top:0.45em;}",
      "html[data-color-scheme='light'] .fp-md-wrap [data-fp-color-scheme-only='dark'],html:not([data-color-scheme='light']) .fp-md-wrap [data-fp-color-scheme-only='light']{display:none!important;}",
    ].join('');
  }

  // Floating fullscreen toggle injected into the standalone tab. The inline
  // script runs because blob: text/html documents execute their own scripts.
  function _fullscreenWidget() {
    return '<button class="fp-fs-btn" id="fpFs" title="全屏" aria-label="切换全屏">⛶</button>'
      + '<script>(function(){var b=document.getElementById("fpFs");if(!b)return;'
      + 'function sync(){b.textContent=document.fullscreenElement?"\\u00d7":"\\u26f6";}'
      + 'b.addEventListener("click",function(){'
      + 'if(document.fullscreenElement){document.exitFullscreen();}'
      + 'else{var el=document.documentElement;if(el.requestFullscreen)el.requestFullscreen();}});'
      + 'document.addEventListener("fullscreenchange",sync);})();<\/script>';
  }

  // Re-wire xlsx sheet tabs in the standalone tab — the modal's addEventListener
  // handlers don't survive outerHTML serialization, so delegate by index.
  function _xlsxTabScript() {
    return '<script>document.addEventListener("click",function(e){'
      + 'var t=e.target.closest&&e.target.closest(".fp-xlsx-tab");if(!t)return;'
      + 'var w=t.closest(".fp-xlsx-wrap");if(!w)return;'
      + 'var tabs=w.querySelectorAll(".fp-xlsx-tab"),panes=w.querySelectorAll(".fp-xlsx-pane");'
      + 'var i=Array.prototype.indexOf.call(tabs,t);'
      + 'for(var k=0;k<tabs.length;k++){tabs[k].classList.remove("active");}'
      + 'for(var j=0;j<panes.length;j++){panes[j].classList.remove("active");}'
      + 't.classList.add("active");if(panes[i])panes[i].classList.add("active");'
      + '});<\/script>';
  }

  function _escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // Inline <img src="/api/files/raw…"> as data URIs on a CLONED subtree so the
  // standalone snapshot is fully self-contained — no auth token, no live file
  // access. Returns a promise; failures leave the original src (broken image is
  // better than a failed export).
  function _inlineAssets(root) {
    var imgs = root.querySelectorAll ? root.querySelectorAll('img') : [];
    var sources = root.querySelectorAll ? root.querySelectorAll('source[srcset]') : [];
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var readBlob = function (targetUrl, fetchHeaders) {
      return fetch(targetUrl, { headers: fetchHeaders, credentials: 'same-origin' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); });
    };
    var blobToDataUrl = function (blob) {
      return new Promise(function (resolve, reject) {
        var fr = new FileReader();
        fr.onload = function () { resolve(fr.result); };
        fr.onerror = function () { reject(fr.error || new Error('read failed')); };
        fr.readAsDataURL(blob);
      });
    };
    var jobs = Array.prototype.map.call(imgs, function (img) {
      var src = img.getAttribute('src') || '';
      if (!src || src.indexOf('data:') === 0) return Promise.resolve();
      var isRaw = src.indexOf('/api/files/raw') >= 0;
      var isBlob = src.indexOf('blob:') === 0;
      if (!isRaw && !isBlob) return Promise.resolve();
      var fallbackSrc = img.getAttribute('data-fp-svg-src') || '';
      return readBlob(src, isRaw ? headers : {})
        .catch(function (err) {
          if (isBlob && fallbackSrc && fallbackSrc.indexOf('/api/files/raw') >= 0) {
            return readBlob(fallbackSrc, headers);
          }
          throw err;
        })
        .then(blobToDataUrl)
        .then(function (dataUrl) { img.setAttribute('src', dataUrl); })
        .catch(function () { /* keep original src */ });
    });
    var sourceJobs = Array.prototype.map.call(sources, function (source) {
      var rawSrcset = source.getAttribute('srcset') || '';
      var candidates = _parseSrcsetCandidates(rawSrcset);
      if (!candidates || !candidates.length) {
        source.remove();
        return Promise.resolve();
      }
      var hasLocal = candidates.some(function (c) {
        return c.url.indexOf('/api/files/raw') >= 0 || c.url.indexOf('blob:') === 0;
      });
      if (!hasLocal) return Promise.resolve();
      return Promise.all(candidates.map(function (c) {
        if (c.url.indexOf('data:') === 0) return Promise.resolve(c.descriptor ? (c.url + ' ' + c.descriptor) : c.url);
        var isRaw = c.url.indexOf('/api/files/raw') >= 0;
        var isBlob = c.url.indexOf('blob:') === 0;
        if (!isRaw && !isBlob) return Promise.resolve(c.descriptor ? (c.url + ' ' + c.descriptor) : c.url);
        return readBlob(c.url, isRaw ? headers : {})
          .then(blobToDataUrl)
          .then(function (dataUrl) { return c.descriptor ? (dataUrl + ' ' + c.descriptor) : dataUrl; })
          .catch(function () { return null; });
      })).then(function (resolved) {
        var kept = resolved.filter(Boolean);
        if (!kept.length) source.remove();
        else source.setAttribute('srcset', kept.join(', '));
      });
    });
    return Promise.all(jobs.concat(sourceJobs));
  }

  // Build a self-contained HTML document from the current rendered preview.
  // Resolves to { html, filename } or null when there's nothing to snapshot
  // (e.g. a binary file). Shared by "open in new tab", "export HTML", "share".
  function _buildStandaloneDoc() {
    if (!_currentFile || _currentFile.isDirectory) return Promise.resolve(null);
    if (_currentFile.isHtml) {
      // Keep scripts isolated in exports and shares as well as in the panel.
      var frame = _overlay && _overlay.querySelector('.fp-html-wrap iframe');
      if (!frame) return Promise.resolve(null);
      var buildFromHtml = function (rawHtml) {
        var snapshot = window.PanelPresentation && typeof window.PanelPresentation.prepare === 'function'
          ? window.PanelPresentation.prepare(rawHtml, frame)
          : rawHtml;
        var clone = frame.cloneNode(true);
        clone.removeAttribute('src');
        clone.removeAttribute('data-fp-preview-url');
        clone.setAttribute('sandbox', 'allow-scripts');
        clone.srcdoc = snapshot;
        clone.hidden = false;
        return {
          html: '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>' + _escapeHtml(_currentFile.filename || 'preview') + '</title>'
            + '<style>html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0}</style>'
            + clone.outerHTML,
          filename: _currentFile.filename,
        };
      };
      if (frame.srcdoc) {
        var snapshot = window.PanelPresentation ? window.PanelPresentation.snapshot(frame) : frame.srcdoc;
        var clone = frame.cloneNode(true);
        clone.srcdoc = snapshot;
        clone.hidden = false;
        return Promise.resolve({
          html: '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>' + _escapeHtml(_currentFile.filename || 'preview') + '</title>'
            + '<style>html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0}</style>'
            + clone.outerHTML,
          filename: _currentFile.filename,
        });
      }
      if (_currentFile.rawContent != null) {
        return Promise.resolve(buildFromHtml(_currentFile.rawContent));
      }
      if (_currentFile.rawUrl) {
        var authHeaders = typeof Auth !== 'undefined' ? Auth.headers() : {};
        return _loadWorkingRawText(_currentFile.rawUrl, authHeaders, 'html').then(function (data) {
          _currentFile.rawContent = data.content;
          return buildFromHtml(data.content);
        });
      }
      return Promise.resolve(null);
    }
    var rendered = _overlay && _overlay.querySelector('.fp-md-wrap, .fp-code-wrap, .fp-xlsx-wrap');
    if (!rendered) {
      if (_currentFile.isImage) {
        var stageImg = _overlay && _overlay.querySelector('.fp-image-wrap .fp-panzoom-stage img');
        if (!stageImg) return Promise.resolve(null);
        var imgWrap = document.createElement('div');
        imgWrap.className = 'fp-standalone-image';
        var imgClone = stageImg.cloneNode(false);
        imgClone.style.transform = '';
        var inlineSvgData = imgClone.getAttribute('data-fp-svg-data');
        if (inlineSvgData) {
          imgClone.setAttribute('src', inlineSvgData);
          imgClone.removeAttribute('data-fp-svg-data');
        }
        imgWrap.appendChild(imgClone);
        var imgBase = (_currentFile.filename || 'preview').replace(/\.[^.]+$/, '');
        return _inlineAssets(imgWrap).then(function () {
          var imgTitle = _escapeHtml(_currentFile.filename || 'preview');
          var imgDoc = '<!DOCTYPE html><html><head><meta charset="utf-8">'
            + '<meta name="viewport" content="width=device-width, initial-scale=1">'
            + '<title>' + imgTitle + '</title>'
            + '<style>' + _standaloneCss() + '</style></head><body>'
            + _fullscreenWidget()
            + imgWrap.outerHTML
            + '</body></html>';
          return { html: imgDoc, filename: imgBase + '.html' };
        });
      }
      return Promise.resolve(null);
    }
    // Always clone: we strip interactive bits and inline images without
    // mutating what's on screen.
    var capture = rendered.cloneNode(true);
    var sheetCopies = capture.querySelectorAll('.fp-xlsx-pane');
    rendered.querySelectorAll('.fp-xlsx-pane').forEach(function (pane, i) {
      if (!sheetCopies[i].hasChildNodes() && pane.__fpRenderSheetInto) pane.__fpRenderSheetInto(sheetCopies[i]);
    });
    capture.querySelectorAll('.fp-error-download').forEach(function (control) {
      control.replaceWith(document.createTextNode('请在文件预览中下载完整文件。'));
    });
    var mdSectionCopies = capture.querySelectorAll('.fp-md-section');
    rendered.querySelectorAll('.fp-md-section').forEach(function (sec, i) {
      var target = mdSectionCopies[i];
      if (!target) return;
      if (sec.classList.contains('is-pending') && typeof sec.__fpRenderSectionInto === 'function') {
        sec.__fpRenderSectionInto(target);
      }
      target.classList.remove('is-pending');
      target.style.minHeight = '';
    });
    capture.querySelectorAll([
      '.fp-md-note-btn',
      '.fp-md-note-editor',
      '.fp-md-outline',
      '.fp-svg-embed-bar',
      '.fp-svg-embed-source',
      '.fp-md-code-bar',
      '.fp-md-code-fold-btn',
      '.fp-md-find-bar',
      '.fp-md-minimap',
      '.fp-md-float-capsule',
      '.fp-md-note-popover',
      '.fp-md-review-rail',
      '.fp-md-source-view',
      '.fp-fm-toggle',
      '.fp-md-task-stat',
      '.fp-md-outline-file',
    ].join(', ')).forEach(function (node) {
      node.remove();
    });
    capture.querySelectorAll('mark.fp-md-find-hit').forEach(function (mark) {
      if (mark.parentNode) {
        mark.parentNode.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      }
    });
    capture.querySelectorAll('.fp-frontmatter.is-collapsed, .fp-callout.is-collapsed, .fp-md-code-block.is-long-collapsed').forEach(function (node) {
      node.classList.remove('is-collapsed', 'is-long-collapsed');
    });
    capture.querySelectorAll('.fp-md-jump-highlight').forEach(function (node) {
      node.classList.remove('fp-md-jump-highlight');
    });
    var pages = capture.querySelector('.fp-code-pages');
    if (pages && _currentFile.rawContent != null) {
      // Snapshots and rich copy need the whole file, not the visible segment.
      pages.remove();
      capture.querySelector('pre > code').textContent = _currentFile.rawContent;
      capture.querySelector('.fp-line-numbers').remove();
    }
    var surfaces = capture.querySelectorAll('[data-fp-surface]');
    rendered.querySelectorAll('[data-fp-surface]').forEach(function (surface, index) {
      surfaces[index].style.fillOpacity = window.getComputedStyle(surface).fillOpacity || '1';
    });
    // Local video streams need live authentication and can be very large.
    // Keep their label in snapshots without exposing a token or local path.
    capture.querySelectorAll('video[src*="/api/files/raw?"]').forEach(function (video) {
      var label = document.createElement('span');
      label.textContent = (video.getAttribute('aria-label') || '视频') + '（请在文件预览中播放）';
      video.replaceWith(label);
    });
    capture.querySelectorAll('.fp-colfilter-btn, .fp-table-search').forEach(function (b) { b.remove(); });
    capture.querySelectorAll('.fp-task-checkbox').forEach(function (checkbox) {
      checkbox.disabled = true;
      checkbox.setAttribute('aria-disabled', 'true');
    });
    capture.querySelectorAll('li.fp-task-item').forEach(function (item) {
      item.removeAttribute('data-fp-task-line');
      item.removeAttribute('data-fp-task-expected');
    });
    var activeScheme = _isLightColorScheme() ? 'light' : 'dark';
    capture.querySelectorAll('source[data-fp-color-scheme]').forEach(function (source) {
      if (source.getAttribute('data-fp-color-scheme') !== activeScheme) {
        source.remove();
      } else {
        source.setAttribute('media', 'all');
      }
    });
    capture.querySelectorAll('[data-fp-color-scheme-only]').forEach(function (node) {
      if (node.getAttribute('data-fp-color-scheme-only') !== activeScheme) {
        node.remove();
      }
    });
    var base = (_currentFile.filename || 'preview').replace(/\.[^.]+$/, '');
    return _inlineAssets(capture).then(function () {
      capture.querySelectorAll('img[data-fp-svg-src]').forEach(function (img) {
        img.removeAttribute('data-fp-svg-src');
      });
      capture.querySelectorAll('[data-fp-color-scheme], [data-fp-color-scheme-only]').forEach(function (node) {
        node.removeAttribute('data-fp-color-scheme');
        node.removeAttribute('data-fp-color-scheme-only');
      });
      var title = _escapeHtml(_currentFile.filename || 'preview');
      var doc = '<!DOCTYPE html><html data-color-scheme="' + activeScheme + '"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>' + title + '</title>'
        + '<link rel="stylesheet" href="' + CDN.hljsCss + '">'
        + '<link rel="stylesheet" href="' + CDN.katexCss + '">'
        + '<style>' + _standaloneCss() + '</style></head><body>'
        + _fullscreenWidget()
        + capture.outerHTML
        + _xlsxTabScript() + _mermaidStandaloneScript() + '</body></html>';
      return { html: doc, filename: base + '.html' };
    });
  }

  var MAX_NATIVE_BROWSER_BINARY_BYTES = 32 * 1024 * 1024;

  function _nativeBrowserHandler() {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      var handler = handlers && (handlers.anymuxOpenBrowser || handlers.tmuxPanelOpenBrowser);
      return handler && typeof handler.postMessage === 'function' ? handler : null;
    } catch (_) {
      return null;
    }
  }

  function _blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var Reader = window.FileReader || FileReader;
      var fr = new Reader();
      fr.onload = function () {
        var result = typeof fr.result === 'string' ? fr.result : '';
        var comma = result.indexOf(',');
        if (comma < 0) return reject(new Error('无法编码文件内容'));
        resolve(result.slice(comma + 1));
      };
      fr.onerror = function () { reject(fr.error || new Error('读取文件失败')); };
      fr.readAsDataURL(blob);
    });
  }

  function _openInNativeBrowser(browserHandler) {
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var filename = _currentFile.filename || 'preview';
    var job;

    if (_currentFile.isPdf) {
      job = fetch(_currentFile.rawUrl, { headers: headers, cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.blob();
        })
        .then(function (blob) {
          if (blob.size > MAX_NATIVE_BROWSER_BINARY_BYTES) {
            throw new Error('文件过大（超过 32MB），请下载原文件');
          }
          return _blobToBase64(blob);
        })
        .then(function (dataBase64) {
          browserHandler.postMessage({ dataBase64: dataBase64, filename: filename });
        });
    } else if (_currentFile.isHtml && _currentFile.previewUrl) {
      browserHandler.postMessage({ url: _currentFile.previewUrl });
      job = Promise.resolve();
    } else if (_currentFile.isText || _currentFile.isMarkdown || _currentFile.isXlsx) {
      var rendered = _overlay && _overlay.querySelector('.fp-html-wrap, .fp-md-wrap, .fp-code-wrap, .fp-xlsx-wrap');
      if (rendered) {
        job = _buildStandaloneDoc().then(function (out) {
          if (out) {
            browserHandler.postMessage({
              html: out.html,
              filename: out.filename || filename,
            });
          }
        });
      } else if (_currentFile.rawContent != null) {
        var rawHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>'
          + _escapeHtml(filename)
          + '</title><style>body{margin:0;padding:16px;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word;}</style></head><body><pre>'
          + _escapeHtml(_currentFile.rawContent) + '</pre></body></html>';
        browserHandler.postMessage({ html: rawHtml, filename: filename + '.html' });
        job = Promise.resolve();
      } else if (_currentFile.rawUrl) {
        browserHandler.postMessage({ url: _currentFile.rawUrl });
        job = Promise.resolve();
      }
    } else if (_currentFile.isImage) {
      job = fetch(_currentFile.rawUrl, { headers: headers, cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.blob();
        })
        .then(function (blob) {
          if (blob.size > MAX_NATIVE_BROWSER_BINARY_BYTES) {
            throw new Error('文件过大（超过 32MB），请下载原文件');
          }
          return _blobToBase64(blob);
        })
        .then(function (dataBase64) {
          browserHandler.postMessage({ dataBase64: dataBase64, filename: filename });
        });
    } else if (_currentFile.rawUrl) {
      browserHandler.postMessage({ url: _currentFile.rawUrl });
      job = Promise.resolve();
    }

    return Promise.resolve(job).catch(function (err) {
      _notifyFailure('在浏览器中打开失败：' + (err && err.message ? err.message : err));
    });
  }

  function _openNewTab() {
    if (!_currentFile || _currentFile.isDirectory) return;
    var browserHandler = _nativeBrowserHandler();
    if (browserHandler) {
      _openInNativeBrowser(browserHandler);
      return;
    }
    if (_currentFile.isPdf) {
      var pdf = _overlay && _overlay.querySelector('.fp-pdf-wrap iframe');
      if (pdf) window.open(pdf.src, '_blank');
      return;
    }
    var nativeWindow = null;
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      nativeWindow = handlers && (handlers.anymuxOpenWindow || handlers.tmuxPanelOpenWindow);
    } catch (_) { /* browser path below */ }
    if (_currentFile.isHtml && _currentFile.previewUrl) {
      if (nativeWindow && typeof nativeWindow.postMessage === 'function') {
        nativeWindow.postMessage({
          url: _currentFile.previewUrl, title: _currentFile.filename || '预览', width: 1100, height: 760,
        });
        return;
      }
      window.open(_currentFile.previewUrl, '_blank', 'noopener');
      return;
    }
    if (_currentFile.isText || _currentFile.isMarkdown || _currentFile.isXlsx) {
      // Open the tab synchronously (popup blockers require a user-gesture-time
      // window.open), then fill it once the self-contained doc is built.
      var rendered = _overlay && _overlay.querySelector('.fp-html-wrap, .fp-md-wrap, .fp-code-wrap, .fp-xlsx-wrap');
      if (rendered) {
        if (nativeWindow && typeof nativeWindow.postMessage === 'function') {
          _buildStandaloneDoc().then(function (out) {
            if (out) nativeWindow.postMessage({
              html: out.html, title: _currentFile.filename || '预览', width: 1100, height: 760,
            });
          });
          return;
        }
        var win = window.open('', '_blank');
        _buildStandaloneDoc().then(function (out) {
          if (!out) { if (win) win.close(); return; }
          var blobUrl = URL.createObjectURL(new Blob([out.html], { type: 'text/html;charset=utf-8' }));
          if (win) { win.location = blobUrl; } else { window.open(blobUrl, '_blank'); }
        });
        return;
      }
      if (nativeWindow && typeof nativeWindow.postMessage === 'function') {
        nativeWindow.postMessage({
          url: _currentFile.rawUrl, title: _currentFile.filename || '预览', width: 1100, height: 760,
        });
        return;
      }
      // Not rendered yet — xlsx has no text content, hand off the raw file.
      if (_currentFile.isXlsx) { window.open(_currentFile.rawUrl, '_blank'); return; }
      // Otherwise fall back to raw text (still UTF-8 to avoid 乱码).
      var blob = new Blob([_currentFile.rawContent || ''], { type: 'text/plain;charset=utf-8' });
      window.open(URL.createObjectURL(blob), '_blank');
    } else {
      window.open(_currentFile.rawUrl, '_blank');
    }
  }

  // Download the rendered preview as a self-contained .html file.
  function _exportHtml() {
    _buildStandaloneDoc().then(function (out) {
      if (!out) { _toast('当前文件无法导出渲染结果', true); return; }
      var blobUrl = URL.createObjectURL(new Blob([out.html], { type: 'text/html;charset=utf-8' }));
      var a = document.createElement('a');
      a.href = blobUrl; a.download = out.filename; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 60000);
    }).catch(function (err) {
      _toast('导出失败：' + _errorMessage(err), true);
    });
  }

  // --- Share link (server-stored snapshot with expiry) ---

  var _HOUR = 3600 * 1000, _DAY = 24 * _HOUR, _MAX_TTL = 90 * _DAY;

  function _shareApi(method, pathSuffix, body) {
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var opts = { method: method, headers: Object.assign({}, headers), credentials: 'same-origin' };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch('/api/share' + (pathSuffix || ''), opts).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || !j.success) throw new Error((j && j.error) || ('HTTP ' + r.status));
        return j.data;
      });
    });
  }

  var _lanHost = null;
  var _lanProtocol = null;
  var _lanPort = null;
  var _lanHostPromise = null;
  function _ensureLanHost() {
    if (_lanHost) return Promise.resolve(_lanHost);
    if (_lanHostPromise) return _lanHostPromise;
    _lanHostPromise = fetch('/api/share/lan-host', {
      headers: typeof Auth !== 'undefined' ? Auth.headers() : {}, cache: 'no-store',
    }).then(function (r) { return r.json(); }).then(function (j) {
      var data = j && j.data;
      _lanHost = (data && data.host) || null;
      _lanProtocol = (data && (data.protocol === 'http' || data.protocol === 'https')) ? (data.protocol + ':') : null;
      _lanPort = (data && Number.isInteger(data.port) && data.port > 0) ? String(data.port) : null;
      return _lanHost;
    }).catch(function () { return null; });
    return _lanHostPromise;
  }

  // Share links are meant for other machines, so prefer the LAN address and
  // external HTTPS port over the loopback origin the panel itself is browsed on.
  function _shareOrigin() {
    if (!_lanHost) return window.location.origin;
    var protocol = _lanProtocol || window.location.protocol;
    var port = _lanPort || window.location.port || (protocol === 'https:' ? '443' : '80');
    return protocol + '//' + _lanHost + ':' + port;
  }

  function _copyText(text) {
    if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
      return window.navigator.clipboard.writeText(text).catch(function () { _copyFallback(text); });
    }
    _copyFallback(text);
    return Promise.resolve();
  }
  function _copyFallback(text) {
    var focused = document.activeElement;
    var host = (_shareDialogClose && document.querySelector('.fp-share-box')) || document.body;
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    host.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    ta.remove();
    if (focused && focused.isConnected) focused.focus();
  }

  function _fmtExpiry(ts) {
    try { return new Date(ts).toLocaleString(); } catch (_) { return String(ts); }
  }

  function _openShareDialog() {
    if (!_currentFile || _currentFile.isDirectory) return;
    if (_shareDialogClose) _shareDialogClose();
    var opener = document.activeElement;

    var ov = document.createElement('div');
    ov.className = 'fp-share-overlay';
    var box = document.createElement('div');
    box.className = 'fp-share-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '生成内网分享链接');
    ov.appendChild(box);

    box.innerHTML =
      '<div class="fp-share-title">生成内网分享链接</div>'
      + '<div class="fp-share-sub">免登录只读快照，到期自动失效</div>'
      + '<div class="fp-share-row">'
      + '  <label class="fp-share-label" for="fpShareTtl">有效期</label>'
      + '  <select class="fp-share-select" id="fpShareTtl">'
      + '    <option value="' + _HOUR + '">1 小时</option>'
      + '    <option value="' + _DAY + '" selected>1 天</option>'
      + '    <option value="' + (7 * _DAY) + '">7 天</option>'
      + '    <option value="' + (30 * _DAY) + '">30 天</option>'
      + '    <option value="custom">自定义…</option>'
      + '  </select>'
      + '  <span class="fp-share-custom" id="fpShareCustom" style="display:none">'
      + '    <input class="fp-share-num" id="fpShareNum" type="number" min="1" value="3" aria-label="自定义时长数值">'
      + '    <select class="fp-share-select" id="fpShareUnit" aria-label="自定义时长单位"><option value="' + _HOUR + '">小时</option><option value="' + _DAY + '" selected>天</option></select>'
      + '  </span>'
      + '</div>'
      + '<div class="fp-share-actions">'
      + '  <button type="button" class="fp-share-btn" id="fpShareCancel">关闭</button>'
      + '  <button type="button" class="fp-share-btn fp-share-primary" id="fpShareGen">生成链接</button>'
      + '</div>'
      + '<div class="fp-share-result" id="fpShareResult" style="display:none"></div>'
      + '<div class="fp-share-listwrap"><div class="fp-share-listtitle">我的分享</div><div class="fp-share-list" id="fpShareList">加载中…</div></div>';

    document.body.appendChild(ov);

    var ttlSel = box.querySelector('#fpShareTtl');
    var customWrap = box.querySelector('#fpShareCustom');
    var numEl = box.querySelector('#fpShareNum');
    var unitEl = box.querySelector('#fpShareUnit');
    var resultEl = box.querySelector('#fpShareResult');
    var listEl = box.querySelector('#fpShareList');
    var genBtn = box.querySelector('#fpShareGen');

    function paletteOpen() {
      return window.CommandPalette && window.CommandPalette.isOpen && window.CommandPalette.isOpen();
    }
    function focusable() {
      return Array.prototype.filter.call(box.querySelectorAll('button, input, select, textarea, a[href], [tabindex]'), function (el) {
        if (el.disabled || el.tabIndex < 0) return false;
        for (var parent = el; parent && parent !== ov; parent = parent.parentElement) {
          if (parent.hidden || window.getComputedStyle(parent).display === 'none') return false;
        }
        return true;
      });
    }
    function onKey(e) {
      if (paletteOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); closeDlg();
      } else if (e.key === 'Tab') {
        var items = focusable(), first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    function onFocus(e) {
      if (!paletteOpen() && !ov.contains(e.target)) box.querySelector('#fpShareCancel').focus();
    }
    function closeDlg(restoreFocus) {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', onFocus);
      ov.remove();
      if (_shareDialogClose === closeDlg) _shareDialogClose = null;
      if (restoreFocus !== false && opener && opener.isConnected && !opener.disabled) opener.focus();
    }
    _shareDialogClose = closeDlg;
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocus);
    box.querySelector('#fpShareCancel').addEventListener('click', function () { closeDlg(); });
    ov.addEventListener('click', function (e) { if (e.target === ov) closeDlg(); });

    ttlSel.addEventListener('change', function () {
      customWrap.style.display = ttlSel.value === 'custom' ? 'inline-flex' : 'none';
    });

    function chosenTtl() {
      var ms = ttlSel.value === 'custom'
        ? (Number(numEl.value) || 0) * (Number(unitEl.value) || _DAY)
        : Number(ttlSel.value);
      return ms;
    }

    function renderList() {
      _ensureLanHost().then(function () { return _shareApi('GET', ''); }).then(function (data) {
        var shares = (data && data.shares) || [];
        if (!shares.length) { listEl.innerHTML = '<div class="fp-share-empty">暂无有效分享</div>'; return; }
        listEl.innerHTML = '';
        shares.forEach(function (s) {
          var url = _shareOrigin() + '/s/' + s.id;
          var row = document.createElement('div');
          row.className = 'fp-share-item';
          row.innerHTML = '<div class="fp-share-item-main">'
            + '<div class="fp-share-item-name">' + _escapeHtml(s.filename) + '</div>'
            + '<div class="fp-share-item-meta">到期 ' + _escapeHtml(_fmtExpiry(s.expiresAt)) + '</div></div>'
            + '<button type="button" class="fp-share-mini" data-act="copy">复制</button>'
            + '<button type="button" class="fp-share-mini fp-share-danger" data-act="revoke">回收</button>';
          row.querySelector('[data-act="copy"]').addEventListener('click', function () {
            _copyText(url); this.textContent = '已复制'; var b = this;
            setTimeout(function () { b.textContent = '复制'; }, 1200);
          });
          var revokeBtn = row.querySelector('[data-act="revoke"]');
          revokeBtn.addEventListener('click', function () {
            if (revokeBtn.disabled) return;
            revokeBtn.disabled = true;
            revokeBtn.textContent = '回收中…';
            _shareApi('DELETE', '/' + encodeURIComponent(s.id))
              .then(function () { renderList(); })
              .catch(function (err) {
                revokeBtn.disabled = false;
                revokeBtn.textContent = '回收';
                _toast('回收失败：' + _errorMessage(err), true);
              });
          });
          listEl.appendChild(row);
        });
      }).catch(function (err) {
        listEl.innerHTML = '<div class="fp-share-empty">列表加载失败：' + _escapeHtml(_errorMessage(err)) + '</div>';
      });
    }

    genBtn.addEventListener('click', function () {
      var ttl = chosenTtl();
      if (!ttl || ttl <= 0) { _toast('请输入有效的有效期', true); return; }
      if (ttl > _MAX_TTL) { _toast('有效期最长 90 天', true); return; }
      genBtn.disabled = true; genBtn.textContent = '生成中…';
      _buildStandaloneDoc().then(function (out) {
        if (!out) throw new Error('当前文件无法生成快照');
        return _shareApi('POST', '', { html: out.html, filename: _currentFile.filename || 'preview', ttlMs: ttl });
      }).then(function (data) {
        return _ensureLanHost().then(function () {
          var url = _shareOrigin() + data.url;
          resultEl.style.display = 'block';
          resultEl.innerHTML = '<div class="fp-share-ok">'
            + '<span class="fp-share-ok-icon" aria-hidden="true">'
            + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
            + '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg></span>'
            + '<span>链接已生成（到期 ' + _escapeHtml(_fmtExpiry(data.expiresAt)) + '）</span></div>'
            + '<div class="fp-share-linkrow"><input class="fp-share-link" id="fpShareLink" aria-label="分享链接" readonly value="' + _escapeHtml(url) + '">'
            + '<button type="button" class="fp-share-btn fp-share-primary" id="fpShareCopy">复制</button></div>';
          var linkInput = resultEl.querySelector('#fpShareLink');
          linkInput.focus(); linkInput.select();
          resultEl.querySelector('#fpShareCopy').addEventListener('click', function () {
            _copyText(url); this.textContent = '已复制'; var b = this;
            setTimeout(function () { b.textContent = '复制'; }, 1200);
          });
          renderList();
        });
      }).catch(function (err) {
        _toast('生成失败：' + _errorMessage(err), true);
      }).finally(function () {
        genBtn.disabled = false; genBtn.textContent = '生成链接';
      });
    });

    box.querySelector('#fpShareCancel').focus();
    renderList();
  }

  // Fetch authenticated bytes from the page's origin and trigger a local
  // Blob download. Avoids handing the URL to the system download manager
  // (which on Android/iOS doesn't share the browser's TLS-trust nor cookies,
  // and fails with "请检查互联网连接状况" on self-signed certs).
  function _blobDownload(url, filename) {
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    return fetch(url, { headers: headers, credentials: 'same-origin' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then(function (blob) {
        var blobUrl = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename || 'download';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 60000);
      });
  }

  function _download() {
    if (!_currentFile || _currentFile.isDirectory) return;
    _blobDownload(_currentFile.rawUrl, _currentFile.filename)
      .catch(function (err) {
        _toast('下载失败：' + _errorMessage(err), true);
      });
  }

  // Text files keep their content in rawContent from the /content fetch;
  // xlsx and friends have none, so the rendered view is the only source.
  function _previewPlainText() {
    if (!_currentFile) return '';
    if (_currentFile.rawContent != null) return _currentFile.rawContent;
    var rendered = _overlay && _overlay.querySelector('.fp-md-wrap, .fp-code-wrap, .fp-xlsx-wrap');
    return rendered ? (rendered.textContent || '') : '';
  }

  function _copyPlainText() {
    var text = _previewPlainText();
    if (!text) { _toast('当前文件没有可复制的文本'); return; }
    _copyText(text).then(function () { _toast('已复制全文（纯文本）'); });
  }

  // Rich copy reuses the export/share snapshot so pasting keeps headings,
  // tables, syntax colours and inline images.
  function _copyRendered() {
    _buildStandaloneDoc().then(function (out) {
      if (!out) { _toast('当前文件没有可复制的渲染结果'); return null; }
      var plain = _previewPlainText();
      var supportsRich = window.ClipboardItem && window.navigator.clipboard
        && typeof window.navigator.clipboard.write === 'function';
      if (!supportsRich) {
        if (!plain) throw new Error('当前浏览器不支持带格式复制');
        return _copyText(plain).then(function () {
          _toast('当前浏览器不支持带格式复制，已复制纯文本');
        });
      }
      return window.navigator.clipboard.write([new window.ClipboardItem({
        'text/html': new Blob([out.html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      })]).then(function () { _toast('已复制全文（带格式）'); });
    }).catch(function (err) {
      _toast('复制失败: ' + (err && err.message ? err.message : err));
    });
  }

  function close(opts) {
    if (typeof document !== 'undefined') {
      if (typeof document.__fpActiveSvgDialogClose === 'function') document.__fpActiveSvgDialogClose();
      if (typeof document.__fpActiveMermaidDialogClose === 'function') document.__fpActiveMermaidDialogClose();
    }
    if (_shareDialogClose) _shareDialogClose(false);
    _closeActionMenu();
    if (_placement === 'side') {
      _closeDockTab(_activeDockTabId, opts);
      return;
    }
    if (!(opts && opts.force) && _overlay && _hasDirtyEditor(_overlay)) {
      _confirmDiscardDirty(_overlay, function () { close({ force: true }); });
      return;
    }
    _previewGeneration++;
    _previewReady = false;
    _stopAutoRefresh();
    _pauseVideos(_overlay);
    _disposePreview(_overlay);
    if (_overlay) _overlay.remove();
    _overlay = null;
    _maximized = false;
    _placement = 'modal';
    _placementButton = null;
    _maximizeButton = null;
    _refreshButton = null;
    _currentFile = null;
    _dirContext = null;
    _currentPaneId = null;
    _currentOpenPath = null;
    if (_dockOverlay && !_dockHidden && _dockTabs.length > 0) {
      _activateDockTab(_activeDockTabId || _dockTabs[0].id);
      document.body.classList.add('fp-side-open');
      if (!_dockOverlay.classList.contains('fp-side-maximized')) {
        _syncDockOpenWidth(parseFloat(_dockOverlay.style.width) || 0);
      }
    } else if (!_dockOverlay) {
      document.body.classList.remove('fp-side-open');
      _syncDockOpenWidth(0);
    }
    _mountBlockTabs();
    var returnFocus = _modalReturnFocus;
    _modalReturnFocus = null;
    if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
    _drainDocumentArrivals().catch(function () { /* keep the arrival for the next visit */ });
  }

  function closeModal() {
    if (_shareDialogClose) _shareDialogClose(false);
    if (_overlay && _placement !== 'side' && !_restoringDock && !_quietOpen && !_overlay.classList.contains('fp-restoring')) close();
  }

  function closeDocked() {
    if (_dockContextKey) _evictParkedDock(_dockContextKey);
    _destroyDock();
  }

  function _showError(body, message, absPath) {
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-error';
    wrap.setAttribute('role', 'alert');
    var msg = document.createElement('div');
    msg.textContent = message;
    wrap.appendChild(msg);
    if (absPath) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-error-download';
      btn.textContent = '下载原文件';
      btn.addEventListener('click', function () {
        var _tp = typeof Auth !== 'undefined' ? Auth.wsTokenParam() : '';
        var url = _machine() + '/api/files/raw?path=' + encodeURIComponent(absPath)
          + (_tp ? '&' + _tp : '');
        var filename = absPath.split('/').pop();
        _blobDownload(url, filename).catch(function (err) {
          _toast('下载失败：' + _errorMessage(err), true);
        });
      });
      wrap.appendChild(btn);
    }
    body.appendChild(wrap);
  }

  function _errorMessage(err, fallback) {
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
      if (typeof err.error === 'string' && err.error.trim()) return err.error.trim();
    }
    return fallback || '请稍后重试';
  }

  // Transient popup for preview feedback — failures that must never be
  // silent even when the surface is hidden or docked, and copy confirmations.
  function _toast(message, isError) {
    try {
      if (window.AppShell && typeof window.AppShell.toast === 'function') {
        window.AppShell.toast(message);
        return;
      }
      if (typeof window.showToast === 'function') {
        window.showToast(message, isError ? 'error' : undefined);
        return;
      }
      if (window.Blocks && window.Blocks.ui && typeof window.Blocks.ui.toast === 'function') {
        window.Blocks.ui.toast(message, { error: !!isError });
      }
    } catch (_) { /* notification must never break previewing */ }
  }
  function _notifyFailure(message) { _toast(message, true); }

  // --- Renderers ---

  var VIDEO_RE = /\.(mp4|m4v|webm|ogv|ogg|mov)(?:[?#]|$)/i;

  function _pauseVideos(root) {
    if (!root) return;
    root.querySelectorAll('video').forEach(function (video) { video.pause(); });
  }

  function _createVideo(url, label) {
    var video = document.createElement('video');
    video.controls = true;
    video.preload = 'metadata';
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', label || '视频预览');
    video.src = url;
    video.textContent = '当前浏览器不支持视频播放。';
    video.addEventListener('error', function () {
      if (video.nextElementSibling && video.nextElementSibling.classList.contains('fp-video-error')) return;
      var message = document.createElement('span');
      message.className = 'fp-video-error';
      message.textContent = '视频加载失败或浏览器不支持此编码，请下载原文件播放。';
      video.after(message);
    });
    return video;
  }

  function _renderVideo(body, url, filename) {
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-video-wrap';
    wrap.appendChild(_createVideo(url, filename));
    body.appendChild(wrap);
  }

  function _parseSvgLength(value) {
    if (value == null) return 0;
    var str = String(value).trim();
    if (!str || str.indexOf('%') >= 0) return 0;
    var m = /^([+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(px|pt|pc|in|cm|mm)?$/i.exec(str);
    if (!m) return 0;
    var num = parseFloat(m[1]);
    if (!isFinite(num) || num <= 0) return 0;
    var unit = (m[2] || 'px').toLowerCase();
    var factors = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };
    return num * (factors[unit] || 1);
  }

  function _parseSvgViewBox(value) {
    if (value == null) return null;
    var parts = String(value).trim().split(/[\s,]+/);
    if (parts.length !== 4) return null;
    var nums = parts.map(Number);
    if (nums.some(function (n) { return !isFinite(n); })) return null;
    if (nums[2] <= 0 || nums[3] <= 0) return null;
    return { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
  }

  function _svgToDataUri(svgText) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
  }

  function _sanitizeAndNormalizeSvg(rawText, options) {
    var text = String(rawText || '').replace(/^\uFEFF/, '');
    while (text) {
      var next = text
        .replace(/^\s+/, '')
        .replace(/^<\?xml\b[\s\S]*?\?>/i, '')
        .replace(/^<!--[\s\S]*?-->/, '')
        .replace(/^<!DOCTYPE\s+[^>\[]*(?:\[[\s\S]*?\])?\s*>/i, '');
      if (next === text) break;
      text = next;
    }
    if (!/^<svg(?=\s|>|\/)/i.test(text)) {
      return { ok: false, error: '无效的 SVG XML' };
    }
    var openTagMatch = /^<svg(?=\s|>|\/)(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(text);
    if (!openTagMatch) {
      return { ok: false, error: '无效的 SVG XML' };
    }
    var openTag = openTagMatch[0];
    var hadXmlns = /\bxmlns\s*=/i.test(openTag);
    var injectAttrs = '';
    if (!hadXmlns) injectAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    if (/\bxlink:/i.test(text) && !/\bxmlns:xlink\s*=/i.test(openTag)) {
      injectAttrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    }
    var prepared = text;
    if (injectAttrs) {
      var closeIdx = openTag.slice(-2) === '/>' ? openTag.length - 2 : openTag.length - 1;
      prepared = openTag.slice(0, closeIdx) + injectAttrs + openTag.slice(closeIdx) + text.slice(openTag.length);
    }
    if (typeof window.DOMParser !== 'function' || typeof window.XMLSerializer !== 'function') {
      return { ok: false, error: '当前环境不支持 SVG 解析' };
    }
    var doc;
    try {
      doc = new window.DOMParser().parseFromString(prepared, 'image/svg+xml');
    } catch (_) {
      return { ok: false, error: '无效的 SVG XML' };
    }
    var root = doc && doc.documentElement;
    if (!root || !root.localName || root.localName.toLowerCase() !== 'svg'
        || doc.getElementsByTagName('parsererror').length > 0) {
      return { ok: false, error: '无效的 SVG XML' };
    }

    var strippedUnsafe = false;
    var blockedTags = {
      script: true, iframe: true, object: true, embed: true,
      applet: true, base: true, meta: true, link: true,
    };
    var allNodes = Array.prototype.slice.call(root.getElementsByTagName('*'));
    for (var i = 0; i < allNodes.length; i++) {
      var node = allNodes[i];
      var tag = node.localName ? node.localName.toLowerCase() : '';
      if (blockedTags[tag] && node.parentNode) {
        node.parentNode.removeChild(node);
        strippedUnsafe = true;
      }
    }

    var walkList = [root].concat(Array.prototype.slice.call(root.getElementsByTagName('*')));
    for (var j = 0; j < walkList.length; j++) {
      var el = walkList[j];
      if (!el.attributes) continue;
      var attrs = Array.prototype.slice.call(el.attributes);
      for (var k = 0; k < attrs.length; k++) {
        var attr = attrs[k];
        var attrName = attr.name;
        var lowerName = attrName.toLowerCase();
        if (/^on/i.test(attrName)) {
          el.removeAttribute(attrName);
          strippedUnsafe = true;
          continue;
        }
        if (lowerName === 'href' || lowerName === 'xlink:href' || lowerName === 'src'
            || lowerName === 'action' || lowerName === 'formaction') {
          var cleanUrl = String(attr.value || '').replace(/[\x00-\x20\x7f]+/g, '');
          if (/^(?:javascript|vbscript):/i.test(cleanUrl) || /^data:\s*text\/html/i.test(cleanUrl)) {
            el.removeAttribute(attrName);
            strippedUnsafe = true;
          }
          continue;
        }
        if (lowerName === 'style' && /expression\s*\(|@import|javascript:/i.test(attr.value || '')) {
          el.removeAttribute(attrName);
          strippedUnsafe = true;
        }
      }
      if (el.localName && el.localName.toLowerCase() === 'style' && el.textContent) {
        var styleText = el.textContent;
        var cleanedStyle = styleText
          .replace(/@import[^;]*;?/gi, '')
          .replace(/expression\s*\([^)]*\)/gi, '')
          .replace(/url\(\s*['"]?\s*javascript:[^)]*\)/gi, 'none');
        if (cleanedStyle !== styleText) {
          el.textContent = cleanedStyle;
          strippedUnsafe = true;
        }
      }
    }

    var attrW = _parseSvgLength(root.getAttribute('width'));
    var attrH = _parseSvgLength(root.getAttribute('height'));
    var vb = _parseSvgViewBox(root.getAttribute('viewBox'));
    var hadConcreteBoth = attrW > 0 && attrH > 0;
    var width, height, hasIntrinsicSize;
    if (hadConcreteBoth) {
      width = attrW;
      height = attrH;
      hasIntrinsicSize = true;
      if (!vb) root.setAttribute('viewBox', '0 0 ' + attrW + ' ' + attrH);
    } else if (attrW > 0 && vb) {
      width = attrW;
      height = attrW * (vb.height / vb.width);
      hasIntrinsicSize = true;
    } else if (attrH > 0 && vb) {
      height = attrH;
      width = attrH * (vb.width / vb.height);
      hasIntrinsicSize = true;
    } else if (vb) {
      width = vb.width;
      height = vb.height;
      hasIntrinsicSize = true;
    } else {
      width = attrW || 300;
      height = attrH || 150;
      hasIntrinsicSize = !!(attrW || attrH);
      root.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    }
    width = Math.max(1, Math.min(16384, width));
    height = Math.max(1, Math.min(16384, height));

    var renderW = Math.round(width);
    var renderH = Math.round(height);
    if (options && options.minRenderEdge > 0 && Math.max(width, height) < options.minRenderEdge) {
      var mult = Math.ceil(options.minRenderEdge / Math.max(width, height));
      renderW = Math.min(8192, Math.max(1, Math.round(width * mult)));
      renderH = Math.min(8192, Math.max(1, Math.round(height * mult)));
    }

    root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    root.setAttribute('width', String(renderW));
    root.setAttribute('height', String(renderH));

    var serialized;
    try {
      serialized = new window.XMLSerializer().serializeToString(root);
    } catch (_) {
      return { ok: false, error: 'SVG 序列化失败' };
    }
    return {
      ok: true,
      svgText: serialized,
      width: Math.round(width),
      height: Math.round(height),
      renderWidth: renderW,
      renderHeight: renderH,
      hasIntrinsicSize: hasIntrinsicSize,
      neededNormalization: !hadXmlns || !hadConcreteBoth || strippedUnsafe,
    };
  }

  function _renderImage(body, url, filename, options) {
    _disposePreview(body);
    body.innerHTML = '';
    options = options || {};
    var wrap = document.createElement('div');
    wrap.className = 'fp-image-wrap';

    var bar = document.createElement('div');
    bar.className = 'fp-panzoom-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '图像控制');
    var mkBtn = function (label, title) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'fp-panzoom-btn';
      b.textContent = label;
      if (title) b.title = title;
      return b;
    };
    var zoomOutBtn = mkBtn('−', '缩小');
    zoomOutBtn.setAttribute('aria-label', '缩小');
    var zoomPct = document.createElement('span');
    zoomPct.className = 'fp-panzoom-pct';
    zoomPct.textContent = '适应';
    var zoomInBtn = mkBtn('+', '放大');
    zoomInBtn.setAttribute('aria-label', '放大');
    var actualBtn = mkBtn('1:1', '实际尺寸');
    var fitBtn = mkBtn('适合', '适应窗口');
    var checkerBtn = mkBtn('棋盘格', '切换透明背景棋盘格');
    checkerBtn.setAttribute('aria-pressed', 'false');
    var lightCanvasBtn = mkBtn('白底', '切换白色背景');
    lightCanvasBtn.setAttribute('aria-pressed', 'false');
    var dimsSpan = document.createElement('span');
    dimsSpan.className = 'fp-panzoom-meta';

    bar.append(zoomOutBtn, zoomPct, zoomInBtn, actualBtn, fitBtn, checkerBtn, lightCanvasBtn);
    var isSvg = /\.svg(?:$|[?#])/i.test(String(filename || url || ''))
      || /^data:image\/svg\+xml/i.test(String(url || ''))
      || typeof options.svgText === 'string';
    var svgSourceBtn = null;
    if (isSvg) {
      svgSourceBtn = mkBtn('源码', '查看 SVG 文本源码');
      svgSourceBtn.setAttribute('aria-pressed', 'false');
      bar.appendChild(svgSourceBtn);
    }
    bar.appendChild(dimsSpan);

    var stage = document.createElement('div');
    stage.className = 'fp-panzoom-stage';
    var img = document.createElement('img');
    if (typeof options.svgText !== 'string') img.src = url;
    img.alt = filename || '预览';
    var errBox = document.createElement('div');
    errBox.className = 'fp-image-error';
    errBox.hidden = true;
    stage.append(img, errBox);

    var sourceBox = document.createElement('div');
    sourceBox.className = 'fp-svg-source';
    sourceBox.hidden = true;

    var scale = 1;
    var tx = 0;
    var ty = 0;
    var fitted = true;
    var checker = false;
    var lightCanvas = false;
    var dragging = false;
    var startX = 0;
    var startY = 0;
    var disposed = false;
    var svgMeta = null;
    var svgBlobUrl = null;
    var svgTextPromise = null;

    function revokeSvgBlob() {
      if (svgBlobUrl && window.URL && typeof window.URL.revokeObjectURL === 'function') {
        try { window.URL.revokeObjectURL(svgBlobUrl); } catch (_) { /* ignore */ }
      }
      svgBlobUrl = null;
    }

    function fitScale() {
      var nw = (svgMeta && svgMeta.width) || img.naturalWidth || 0;
      var nh = (svgMeta && svgMeta.height) || img.naturalHeight || 0;
      var sw = (stage.clientWidth || 320) - 24;
      var sh = (stage.clientHeight || 240) - 24;
      if (!nw || !nh || sw <= 0 || sh <= 0) return 1;
      if (isSvg && Math.max(nw, nh) < 240) {
        return Math.min(4, (sw * 0.65) / nw, (sh * 0.65) / nh);
      }
      return Math.min(1, sw / nw, sh / nh);
    }

    function applyTransform() {
      var s = fitted ? fitScale() : scale;
      zoomPct.textContent = fitted ? '适应' : Math.round(s * 100) + '%';
      img.style.transform = 'translate3d(' + tx.toFixed(1) + 'px, ' + ty.toFixed(1) + 'px, 0) scale(' + s.toFixed(4) + ')';
    }

    function showImageError(message) {
      img.hidden = true;
      errBox.textContent = message;
      errBox.hidden = false;
    }

    function loadSvgText() {
      if (typeof options.svgText === 'string') return Promise.resolve(options.svgText);
      if (svgTextPromise) return svgTextPromise;
      if (typeof window.fetch !== 'function') {
        return Promise.reject(new Error('当前环境不支持读取 SVG'));
      }
      var hdrs = (window.Auth && Auth.headers) ? Auth.headers() : {};
      svgTextPromise = fetch(url, { headers: hdrs, cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); });
      return svgTextPromise;
    }

    img.addEventListener('load', function () {
      if (disposed) return;
      errBox.hidden = true;
      img.hidden = false;
      if (svgMeta) {
        if (svgMeta.hasIntrinsicSize || (!img.naturalWidth && !img.naturalHeight)) {
          dimsSpan.textContent = svgMeta.width + ' × ' + svgMeta.height;
        }
      } else if (img.naturalWidth && img.naturalHeight) {
        dimsSpan.textContent = img.naturalWidth + ' × ' + img.naturalHeight;
      }
      applyTransform();
    });

    img.addEventListener('error', function () {
      if (disposed) return;
      showImageError(isSvg
        ? 'SVG 图像加载失败，可点击上方「源码」查看原始内容'
        : '图片加载失败');
    });

    if (isSvg) {
      loadSvgText().then(function (text) {
        if (disposed) return;
        var parsed = _sanitizeAndNormalizeSvg(text, { minRenderEdge: 512 });
        if (!parsed.ok) {
          showImageError('SVG 解析失败：' + parsed.error + '，可点击上方「源码」查看原始文件');
          return;
        }
        svgMeta = parsed;
        errBox.hidden = true;
        img.hidden = false;
        img.style.width = parsed.width + 'px';
        img.style.height = parsed.height + 'px';
        if (parsed.hasIntrinsicSize || (!img.naturalWidth && !img.naturalHeight)) {
          dimsSpan.textContent = parsed.width + ' × ' + parsed.height;
        }
        var dataUri = _svgToDataUri(parsed.svgText);
        if (parsed.svgText.length <= 2 * 1024 * 1024) {
          img.setAttribute('data-fp-svg-data', dataUri);
        }
        var normalizedUrl = dataUri;
        if (window.URL && typeof window.URL.createObjectURL === 'function' && typeof window.Blob === 'function') {
          try {
            revokeSvgBlob();
            svgBlobUrl = window.URL.createObjectURL(new window.Blob([parsed.svgText], { type: 'image/svg+xml;charset=utf-8' }));
            normalizedUrl = svgBlobUrl;
          } catch (_) {
            normalizedUrl = dataUri;
          }
        }
        img.src = normalizedUrl;
        applyTransform();
      }).catch(function () {
        /* Fallback to raw img.src or user clicking 源码 for detailed error */
      });
    }

    zoomOutBtn.addEventListener('click', function () {
      var base = fitted ? fitScale() : scale;
      fitted = false;
      scale = Math.max(0.1, base / 1.25);
      applyTransform();
    });
    zoomInBtn.addEventListener('click', function () {
      var base = fitted ? fitScale() : scale;
      fitted = false;
      scale = Math.min(8, base * 1.25);
      applyTransform();
    });
    actualBtn.addEventListener('click', function () {
      fitted = false;
      scale = 1;
      tx = 0;
      ty = 0;
      applyTransform();
    });
    fitBtn.addEventListener('click', function () {
      fitted = true;
      tx = 0;
      ty = 0;
      applyTransform();
    });
    checkerBtn.addEventListener('click', function () {
      checker = !checker;
      if (checker && lightCanvas) {
        lightCanvas = false;
        lightCanvasBtn.classList.remove('is-active');
        lightCanvasBtn.setAttribute('aria-pressed', 'false');
        stage.classList.remove('is-light-canvas');
      }
      checkerBtn.classList.toggle('is-active', checker);
      checkerBtn.setAttribute('aria-pressed', checker ? 'true' : 'false');
      stage.classList.toggle('is-checkerboard', checker);
    });
    lightCanvasBtn.addEventListener('click', function () {
      lightCanvas = !lightCanvas;
      if (lightCanvas && checker) {
        checker = false;
        checkerBtn.classList.remove('is-active');
        checkerBtn.setAttribute('aria-pressed', 'false');
        stage.classList.remove('is-checkerboard');
      }
      lightCanvasBtn.classList.toggle('is-active', lightCanvas);
      lightCanvasBtn.setAttribute('aria-pressed', lightCanvas ? 'true' : 'false');
      stage.classList.toggle('is-light-canvas', lightCanvas);
    });

    stage.addEventListener('wheel', function (e) {
      e.preventDefault();
      var base = fitted ? fitScale() : scale;
      fitted = false;
      scale = Math.max(0.1, Math.min(8, base * (e.deltaY > 0 ? 0.9 : 1.1)));
      applyTransform();
    });
    var dragListenersBound = false;
    var unbindDragListeners = function () {
      if (!dragListenersBound) return;
      dragListenersBound = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
    var onMove = function (e) {
      if (!dragging) return;
      tx = e.clientX - startX;
      ty = e.clientY - startY;
      applyTransform();
    };
    var onUp = function () {
      unbindDragListeners();
      if (!dragging) return;
      dragging = false;
      stage.classList.remove('is-dragging');
    };
    stage.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || disposed) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX - tx;
      startY = e.clientY - ty;
      stage.classList.add('is-dragging');
      if (!dragListenersBound) {
        dragListenersBound = true;
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        window.addEventListener('blur', onUp);
      }
    });

    // Touch / pen pointer pan & 2-finger pinch zoom (mouse uses mousedown path above).
    var activePointers = new Map();
    var pointerListenersBound = false;
    var pinchStartDist = 0;
    var pinchStartScale = 1;
    var pinchStartMidX = 0;
    var pinchStartMidY = 0;
    var pinchStartTx = 0;
    var pinchStartTy = 0;

    function pointerMetrics() {
      var pts = Array.from(activePointers.values());
      if (pts.length < 2) return null;
      var dx = pts[1].x - pts[0].x;
      var dy = pts[1].y - pts[0].y;
      return {
        dist: Math.hypot(dx, dy),
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
      };
    }

    function beginPinchFromPointers() {
      var m = pointerMetrics();
      if (!m) return;
      pinchStartDist = m.dist;
      pinchStartScale = fitted ? fitScale() : scale;
      pinchStartMidX = m.midX;
      pinchStartMidY = m.midY;
      pinchStartTx = tx;
      pinchStartTy = ty;
    }

    var unbindPointerListeners = function () {
      if (!pointerListenersBound) return;
      pointerListenersBound = false;
      window.removeEventListener('pointermove', onStagePointerMove);
      window.removeEventListener('pointerup', onStagePointerEnd);
      window.removeEventListener('pointercancel', onStagePointerEnd);
      window.removeEventListener('blur', onStagePointerBlur);
    };

    var onStagePointerMove = function (e) {
      var pid = e.pointerId != null ? e.pointerId : 0;
      if (!activePointers.has(pid)) return;
      activePointers.set(pid, { x: e.clientX, y: e.clientY });
      if (activePointers.size >= 2) {
        var m = pointerMetrics();
        if (m && pinchStartDist > 4) {
          fitted = false;
          scale = Math.max(0.1, Math.min(8, pinchStartScale * (m.dist / pinchStartDist)));
          tx = pinchStartTx + (m.midX - pinchStartMidX);
          ty = pinchStartTy + (m.midY - pinchStartMidY);
          applyTransform();
        }
      } else if (activePointers.size === 1) {
        tx = e.clientX - startX;
        ty = e.clientY - startY;
        applyTransform();
      }
    };

    var onStagePointerEnd = function (e) {
      var pid = e.pointerId != null ? e.pointerId : 0;
      if (!activePointers.has(pid)) return;
      activePointers.delete(pid);
      if (activePointers.size === 1) {
        var rem = activePointers.values().next().value;
        startX = rem.x - tx;
        startY = rem.y - ty;
        pinchStartDist = 0;
      } else if (activePointers.size >= 2) {
        beginPinchFromPointers();
      } else {
        pinchStartDist = 0;
        stage.classList.remove('is-dragging');
        unbindPointerListeners();
      }
    };

    var onStagePointerBlur = function () {
      activePointers.clear();
      pinchStartDist = 0;
      stage.classList.remove('is-dragging');
      unbindPointerListeners();
    };

    stage.addEventListener('pointerdown', function (e) {
      if (disposed || e.pointerType === 'mouse') return;
      var pid = e.pointerId != null ? e.pointerId : 0;
      activePointers.set(pid, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 1) {
        startX = e.clientX - tx;
        startY = e.clientY - ty;
        stage.classList.add('is-dragging');
      } else if (activePointers.size === 2) {
        beginPinchFromPointers();
      }
      if (!pointerListenersBound) {
        pointerListenersBound = true;
        window.addEventListener('pointermove', onStagePointerMove);
        window.addEventListener('pointerup', onStagePointerEnd);
        window.addEventListener('pointercancel', onStagePointerEnd);
        window.addEventListener('blur', onStagePointerBlur);
      }
    });

    // TouchEvent fallback when PointerEvents are not emitted (e.g., older touch WebViews).
    var touchMode = null;
    stage.addEventListener('touchstart', function (e) {
      if (disposed || activePointers.size > 0 || !e.touches || !e.touches.length) return;
      if (e.touches.length === 1) {
        touchMode = 'pan';
        startX = e.touches[0].clientX - tx;
        startY = e.touches[0].clientY - ty;
        stage.classList.add('is-dragging');
      } else if (e.touches.length >= 2) {
        touchMode = 'pinch';
        var t0 = e.touches[0], t1 = e.touches[1];
        pinchStartDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        pinchStartScale = fitted ? fitScale() : scale;
        pinchStartMidX = (t0.clientX + t1.clientX) / 2;
        pinchStartMidY = (t0.clientY + t1.clientY) / 2;
        pinchStartTx = tx;
        pinchStartTy = ty;
      }
    }, { passive: true });
    stage.addEventListener('touchmove', function (e) {
      if (!touchMode || activePointers.size > 0 || !e.touches || !e.touches.length) return;
      e.preventDefault();
      if (touchMode === 'pinch' && e.touches.length >= 2) {
        var t0 = e.touches[0], t1 = e.touches[1];
        var dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        var midX = (t0.clientX + t1.clientX) / 2;
        var midY = (t0.clientY + t1.clientY) / 2;
        if (pinchStartDist > 4) {
          fitted = false;
          scale = Math.max(0.1, Math.min(8, pinchStartScale * (dist / pinchStartDist)));
          tx = pinchStartTx + (midX - pinchStartMidX);
          ty = pinchStartTy + (midY - pinchStartMidY);
          applyTransform();
        }
      } else if (touchMode === 'pan' && e.touches.length === 1) {
        tx = e.touches[0].clientX - startX;
        ty = e.touches[0].clientY - startY;
        applyTransform();
      }
    }, { passive: false });
    var onTouchEnd = function (e) {
      if (!touchMode) return;
      if (e.touches && e.touches.length === 1) {
        touchMode = 'pan';
        startX = e.touches[0].clientX - tx;
        startY = e.touches[0].clientY - ty;
        pinchStartDist = 0;
      } else {
        touchMode = null;
        pinchStartDist = 0;
        stage.classList.remove('is-dragging');
      }
    };
    stage.addEventListener('touchend', onTouchEnd);
    stage.addEventListener('touchcancel', onTouchEnd);

    var stageObserver = null;
    if (typeof window.ResizeObserver === 'function') {
      stageObserver = new window.ResizeObserver(function () {
        if (!disposed && fitted) applyTransform();
      });
      stageObserver.observe(stage);
    }

    wrap.__fpImageDispose = function () {
      disposed = true;
      dragging = false;
      touchMode = null;
      activePointers.clear();
      pinchStartDist = 0;
      stage.classList.remove('is-dragging');
      unbindDragListeners();
      unbindPointerListeners();
      if (stageObserver) {
        stageObserver.disconnect();
        stageObserver = null;
      }
      revokeSvgBlob();
    };
    stage.addEventListener('dblclick', function () {
      if (fitted) {
        fitted = false;
        scale = 1;
      } else {
        fitted = true;
        tx = 0;
        ty = 0;
      }
      applyTransform();
    });

    if (svgSourceBtn) {
      var showingSource = false;
      var loadedSource = false;
      svgSourceBtn.addEventListener('click', function () {
        showingSource = !showingSource;
        svgSourceBtn.classList.toggle('is-active', showingSource);
        svgSourceBtn.setAttribute('aria-pressed', showingSource ? 'true' : 'false');
        stage.hidden = showingSource;
        sourceBox.hidden = !showingSource;
        if (showingSource && !loadedSource) {
          loadedSource = true;
          sourceBox.innerHTML = '<div class="fp-loading">读取 SVG 源码…</div>';
          loadSvgText()
            .then(function (text) {
              if (!disposed) _renderCode(sourceBox, text, 'xml');
            })
            .catch(function (err) {
              svgTextPromise = null;
              loadedSource = false;
              if (!disposed) {
                sourceBox.textContent = '读取 SVG 源码失败：' + (err && err.message ? err.message : err);
              }
            });
        }
      });
    }

    wrap.append(bar, stage, sourceBox);
    body.appendChild(wrap);
  }

  function _renderHtml(body, content, targetLine, showSource, htmlOptions) {
    htmlOptions = htmlOptions || {};
    var previewSite = htmlOptions.previewSite || null;
    var wrap = document.createElement('div');
    wrap.className = 'fp-html-wrap';
    var frame = document.createElement('iframe');
    frame.title = 'HTML 预览';
    frame.referrerPolicy = 'no-referrer';
    if (previewSite && previewSite.url) {
      // Same-directory resources load under /p/:grantId/* with HTTP CSP: sandbox.
      // Never grant allow-same-origin, allow-top-navigation, or allow-popups-to-escape-sandbox.
      frame.setAttribute('sandbox', 'allow-scripts allow-forms');
      frame.setAttribute('data-fp-preview-url', previewSite.url);
      if (previewSite.grantId) frame.setAttribute('data-fp-preview-grant', previewSite.grantId);
      if (previewSite.isPresentation && window.PanelPresentation && typeof window.PanelPresentation.attach === 'function') {
        window.PanelPresentation.attach(frame);
      }
      frame.src = previewSite.url;
    } else {
      // Scripts can render interactive reports, but cannot access the panel's
      // origin, credentials, native bridge, top-level navigation or popups.
      frame.setAttribute('sandbox', 'allow-scripts');
      if (window.PanelPresentation) window.PanelPresentation.mount(frame, content);
      else frame.srcdoc = content;
    }
    var source = document.createElement('div');
    source.className = 'fp-html-source';
    var sourceRendered = false;
    var sourceLoading = false;
    function update() {
      if (showSource && !sourceRendered && !sourceLoading) {
        if (content != null) {
          _renderCode(source, content, 'html', targetLine);
          sourceRendered = true;
        } else if (typeof htmlOptions.loadSource === 'function') {
          sourceLoading = true;
          source.innerHTML = '<div class="fp-loading" role="status">正在读取源码…</div>';
          Promise.resolve(htmlOptions.loadSource()).then(function (loaded) {
            sourceLoading = false;
            content = typeof loaded === 'string' ? loaded : (loaded && loaded.content != null ? loaded.content : '');
            if (typeof htmlOptions.onContent === 'function') htmlOptions.onContent(content);
            source.innerHTML = '';
            _renderCode(source, content, 'html', targetLine);
            sourceRendered = true;
          }).catch(function (err) {
            sourceLoading = false;
            _showError(source, (err && err.message) || '读取源码失败');
          });
        }
      }
      frame.hidden = !!showSource;
      source.hidden = !showSource;
      wrap.setAttribute('data-source-visible', showSource ? 'true' : 'false');
    }
    wrap.__fpToggleSource = function () { showSource = !showSource; update(); };
    update();
    wrap.appendChild(frame);
    wrap.appendChild(source);
    body.appendChild(wrap);
  }

  function _renderPdf(body, url, filename) {
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-pdf-wrap';
    var iframe = document.createElement('iframe');
    iframe.title = 'PDF 预览';
    var toolbar = document.createElement('div');
    toolbar.className = 'fp-document-toolbar';
    var download = document.createElement('button');
    download.type = 'button';
    download.textContent = '下载 PDF';
    download.addEventListener('click', function () {
      _blobDownload(url + '&download=1', filename).catch(function (err) {
        _notifyFailure('下载失败：' + _errorMessage(err));
      });
    });
    toolbar.appendChild(download);
    wrap.appendChild(toolbar);
    body.appendChild(wrap);
    // iframe navigation sends Accept: text/html, where query tokens are
    // deliberately refused. Fetch with Bearer auth before invoking the viewer.
    return fetch(url, { headers: typeof Auth !== 'undefined' ? Auth.headers() : {}, cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('PDF 加载失败（HTTP ' + response.status + '）');
        return response.blob();
      })
      .then(function (blob) {
        var blobUrl = window.URL.createObjectURL(blob);
        iframe.setAttribute('data-fp-blob-url', blobUrl);
        iframe.src = blobUrl;
        wrap.appendChild(iframe);
      });
  }

  // --- xlsx (ExcelJS → styled HTML tables) ---

  function _argbToCss(argb) {
    // ExcelJS colors are 'AARRGGBB'. Theme/indexed colors lack argb → skip.
    if (!argb || typeof argb !== 'string' || argb.length < 6) return null;
    var hex = argb.length === 8 ? argb.slice(2) : argb;
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
    return '#' + hex;
  }

  function _xlsxColStyle(width) {
    // ExcelJS width ≈ character units; ~7px per char is a decent approximation.
    if (!width || !isFinite(width)) return '';
    return ' style="width:' + Math.round(width * 7) + 'px"';
  }

  var _xlsxIdSeq = 0;

  function _hexLuminance(hex) {
    var r = parseInt(hex.slice(1, 3), 16);
    var g = parseInt(hex.slice(3, 5), 16);
    var b = parseInt(hex.slice(5, 7), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  function _isLightColorScheme() {
    if (typeof document === 'undefined' || !document.documentElement) return false;
    return document.documentElement.getAttribute('data-color-scheme') === 'light';
  }

  // Pick black/white text for a given background so a fill never hides its text.
  function _contrastText(hex) {
    return _hexLuminance(hex) > 0.55 ? '#1f2328' : '#f5f5f5';
  }

  function _xlsxCellStyle(cell) {
    var s = [];
    var f = cell.font || {};
    if (f.bold) s.push('font-weight:600');
    if (f.italic) s.push('font-style:italic');
    if (f.underline) s.push('text-decoration:underline');
    if (f.size) s.push('font-size:' + f.size + 'px');
    var fill = cell.fill;
    var bg = (fill && fill.type === 'pattern' && fill.fgColor)
      ? _argbToCss(fill.fgColor.argb) : null;
    if (bg) s.push('background:' + bg);
    var fc = f.color && _argbToCss(f.color.argb);
    if (fc) {
      if (!bg) {
        var lum = _hexLuminance(fc);
        var clashes = _isLightColorScheme() ? lum > 0.75 : lum < 0.25;
        if (!clashes) s.push('color:' + fc);
      } else {
        s.push('color:' + fc);
      }
    } else if (bg) {
      // Cell has a fill but no explicit font color (Excel "auto" = black on a
      // white sheet). On our table the fill could be light or dark, so derive a
      // contrasting color from its luminance instead of inheriting the default.
      s.push('color:' + _contrastText(bg));
    }
    var a = cell.alignment || {};
    if (a.horizontal) s.push('text-align:' + a.horizontal);
    if (a.vertical) s.push('vertical-align:' + (a.vertical === 'middle' ? 'middle' : a.vertical));
    if (a.wrapText) s.push('white-space:normal');
    return s.length ? ' style="' + s.join(';') + '"' : '';
  }

  // Build a lookup of merged ranges so we emit rowspan/colspan on the
  // top-left cell and skip the cells it covers.
  function _xlsxMerges(ws, rowCount, colCount) {
    var masters = {}; // "r,c" -> {rowspan, colspan}
    var covered = {}; // "r,c" -> true (non-master cells inside a merge)
    var ranges = (ws.model && ws.model.merges) || [];
    ranges.forEach(function (range) {
      var m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
      if (!m) return;
      var c1 = _colToNum(m[1]), r1 = +m[2], c2 = _colToNum(m[3]), r2 = +m[4];
      if (r1 > rowCount || c1 > colCount) return;
      r2 = Math.min(r2, rowCount);
      c2 = Math.min(c2, colCount);
      masters[r1 + ',' + c1] = { rowspan: r2 - r1 + 1, colspan: c2 - c1 + 1 };
      for (var r = r1; r <= r2; r++) {
        for (var c = c1; c <= c2; c++) {
          if (r === r1 && c === c1) continue;
          covered[r + ',' + c] = true;
        }
      }
    });
    return { masters: masters, covered: covered };
  }

  function _colToNum(letters) {
    var n = 0;
    for (var i = 0; i < letters.length; i++) {
      n = n * 26 + (letters.charCodeAt(i) - 64);
    }
    return n;
  }

  function _xlsxSheetTable(ws) {
    var colCount = ws.actualColumnCount || ws.columnCount || 0;
    var rowCount = ws.actualRowCount || ws.rowCount || 0;
    if (Math.max(1, rowCount) * Math.max(1, colCount) > 5000) return null;
    var merges = _xlsxMerges(ws, rowCount, colCount);
    // Keep row 1 inside <thead> only when no row-1 merge spans down into body rows.
    var headHasRowspan = false;
    for (var hc = 1; hc <= colCount; hc++) {
      var hSpan = merges.masters['1,' + hc];
      if (hSpan && hSpan.rowspan > 1) { headHasRowspan = true; break; }
    }
    var useThead = rowCount >= 1 && !headHasRowspan;
    var chars = 0;
    var html = '<table class="fp-xlsx-table"><colgroup>';
    for (var c = 1; c <= colCount; c++) {
      var col = ws.getColumn(c);
      html += '<col' + _xlsxColStyle(col && col.width) + '>';
    }
    html += '</colgroup>';
    function renderRow(r, cellTag) {
      var row = ws.getRow(r);
      var out = '<tr>';
      for (var cc = 1; cc <= colCount; cc++) {
        var key = r + ',' + cc;
        if (merges.covered[key]) continue;
        var cell = row.getCell(cc);
        var span = merges.masters[key];
        var attrs = (cellTag === 'th' ? ' scope="col"' : '') + _xlsxCellStyle(cell);
        if (span) {
          if (span.rowspan > 1) attrs += ' rowspan="' + span.rowspan + '"';
          if (span.colspan > 1) attrs += ' colspan="' + span.colspan + '"';
        }
        var text = cell.text != null ? String(cell.text) : '';
        chars += text.length;
        if (text.length > 4000 || chars > 65536) return null;
        out += '<' + cellTag + attrs + '>' + _escapeHtml(text) + '</' + cellTag + '>';
      }
      return out + '</tr>';
    }
    var startBody = 1;
    if (useThead) {
      var headRow = renderRow(1, 'th');
      if (headRow === null) return null;
      html += '<thead>' + headRow + '</thead>';
      startBody = 2;
    }
    html += '<tbody>';
    for (var r = startBody; r <= rowCount; r++) {
      var bodyRow = renderRow(r, 'td');
      if (bodyRow === null) return null;
      html += bodyRow;
    }
    return html + '</tbody></table>';
  }

  function _renderXlsx(body, rawUrl, filename, isCurrent) {
    isCurrent = isCurrent || function () { return true; };
    body.innerHTML = '<div class="fp-loading" role="status">正在读取表格…</div>';
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    return Promise.all([
      _loadScript(CDN.exceljs),
      fetch(rawUrl, { headers: headers, cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      }),
    ])
      .then(function (results) {
        if (!isCurrent()) return null;
        var buf = results[1];
        var wb = new window.ExcelJS.Workbook();
        return wb.xlsx.load(buf);
      })
      .then(function (wb) {
        if (!wb || !isCurrent()) return false;
        var sheets = [];
        wb.eachSheet(function (ws) { sheets.push(ws); });
        if (!sheets.length) throw new Error('空工作簿');

        _disposePreview(body);
        body.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.className = 'fp-xlsx-wrap';

        var tabs = document.createElement('div');
        tabs.className = 'fp-xlsx-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', '工作表');
        var panes = document.createElement('div');
        panes.className = 'fp-xlsx-panes';
        var tabEls = [];
        var activateSheet = [];

        sheets.forEach(function (ws, i) {
          var seq = ++_xlsxIdSeq;
          var tab = document.createElement('button');
          tab.type = 'button';
          tab.id = 'fp-xlsx-tab-' + seq;
          tab.className = 'fp-xlsx-tab' + (i === 0 ? ' active' : '');
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
          tab.setAttribute('aria-controls', 'fp-xlsx-pane-' + seq);
          tab.tabIndex = i === 0 ? 0 : -1;
          tab.textContent = ws.name || ('工作表 ' + (i + 1));
          var pane = document.createElement('div');
          pane.id = 'fp-xlsx-pane-' + seq;
          pane.className = 'fp-xlsx-pane' + (i === 0 ? ' active' : '');
          pane.setAttribute('role', 'tabpanel');
          pane.setAttribute('aria-labelledby', tab.id);
          var drawn = false;
          pane.__fpRenderSheetInto = function (target) {
            var html = _xlsxSheetTable(ws);
            if (html === null) {
              _renderUnavailable(target, '工作表较大，已暂停表格渲染。请下载完整文件查看。', rawUrl, filename);
            } else {
              target.innerHTML = html;
              if (target === pane) _attachColumnFilters(target.querySelector('.fp-xlsx-table'));
            }
          };
          function drawSheet() {
            if (drawn) return;
            drawn = true;
            pane.__fpRenderSheetInto(pane);
          }
          function selectTab() {
            if (typeof wrap.__fpXlsxDispose === 'function') wrap.__fpXlsxDispose();
            tabs.querySelectorAll('.fp-xlsx-tab').forEach(function (t) {
              t.classList.remove('active');
              t.setAttribute('aria-selected', 'false');
              t.tabIndex = -1;
            });
            panes.querySelectorAll('.fp-xlsx-pane').forEach(function (p) { p.classList.remove('active'); });
            tab.classList.add('active');
            tab.setAttribute('aria-selected', 'true');
            tab.tabIndex = 0;
            pane.classList.add('active');
            drawSheet();
          }
          tab.addEventListener('click', selectTab);
          tab.addEventListener('keydown', function (e) {
            var next = -1;
            if (e.key === 'ArrowRight') next = (i + 1) % tabEls.length;
            else if (e.key === 'ArrowLeft') next = (i + tabEls.length - 1) % tabEls.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = tabEls.length - 1;
            if (next >= 0) {
              e.preventDefault();
              activateSheet[next]();
              tabEls[next].focus();
            }
          });
          tabEls.push(tab);
          activateSheet.push(selectTab);
          tabs.appendChild(tab);
          panes.appendChild(pane);
          if (i === 0) drawSheet();
        });

        if (sheets.length > 1) wrap.appendChild(tabs);
        wrap.appendChild(panes);
        body.appendChild(wrap);
      });
  }

  // --- csv / tsv (parsed → table, reusing the xlsx table styling) ---

  function _isCsvPath(p) { return /\.(csv|tsv)$/i.test(p || ''); }

  function _csvDelim(absPath, text) {
    if (/\.tsv$/i.test(absPath)) return '\t';
    var first = (text.split('\n', 1)[0] || '');
    var cand = [',', ';', '\t'];
    var best = ',', bestN = -1;
    cand.forEach(function (d) {
      var n = first.split(d).length - 1;
      if (n > bestN) { bestN = n; best = d; }
    });
    return best;
  }

  // RFC 4180: handles quoted fields, escaped quotes (""), and newlines/delims
  // inside quotes.
  function _parseCsv(text, delim) {
    var rows = [], row = [], field = '', inQ = false, i = 0, n = text.length;
    while (i < n) {
      var c = text.charAt(i);
      if (inQ) {
        if (c === '"') {
          if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"') { inQ = true; i++; continue; }
      if (c === delim) { row.push(field); field = ''; i++; continue; }
      if (c === '\r') { i++; continue; }
      if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
      field += c; i++;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function _renderCsv(body, content, absPath) {
    var rows = _parseCsv(content, _csvDelim(absPath, content));
    var cells = 0;
    if (rows.some(function (row) { cells += row.length; return cells > 5000; })) {
      _renderCode(body, content, 'plaintext', null, true);
      return;
    }
    // Drop a trailing blank row from a final newline.
    if (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
    if (!rows.length) { _renderCode(body, content, 'plaintext'); return; }

    var MAX_ROWS = 2000;
    var truncated = rows.length > MAX_ROWS;
    if (truncated) rows = rows.slice(0, MAX_ROWS);

    var html = '<table class="fp-xlsx-table"><thead><tr>';
    var headCells = rows[0];
    for (var hc = 0; hc < headCells.length; hc++) {
      html += '<th scope="col">' + _escapeHtml(headCells[hc]) + '</th>';
    }
    html += '</tr></thead><tbody>';
    for (var r = 1; r < rows.length; r++) {
      html += '<tr>';
      var rowCells = rows[r];
      for (var c = 0; c < rowCells.length; c++) {
        html += '<td>' + _escapeHtml(rowCells[c]) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table>';

    _disposePreview(body);
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-xlsx-wrap';
    var panes = document.createElement('div');
    panes.className = 'fp-xlsx-panes';
    var pane = document.createElement('div');
    pane.className = 'fp-xlsx-pane active';
    pane.innerHTML = html;
    panes.appendChild(pane);
    wrap.appendChild(panes);
    if (truncated) {
      var note = document.createElement('div');
      note.className = 'fp-dir-truncated';
      note.textContent = '已截断显示前 ' + MAX_ROWS + ' 行';
      wrap.appendChild(note);
    }
    body.appendChild(wrap);
    _attachColumnFilters(wrap.querySelector('.fp-xlsx-table'));
  }

  // --- Excel-style per-column filter (xlsx & csv flat tables) ---

  function _attachColumnFilters(table) {
    if (!table || !table.tBodies || !table.tBodies[0]) return;
    // Merged cells break column/row indexing — skip those tables.
    if (table.querySelector('[rowspan],[colspan]')) return;
    var header = null;
    var dataRows = null;
    if (table.tHead && table.tHead.rows && table.tHead.rows.length) {
      header = table.tHead.rows[0];
      dataRows = Array.prototype.slice.call(table.tBodies[0].rows);
      if (!dataRows.length) return;
    } else {
      var rows = Array.prototype.slice.call(table.tBodies[0].rows);
      if (rows.length < 2) return;
      header = rows[0];
      dataRows = rows.slice(1);
    }
    var filters = {}; // colIndex -> Set(allowed values); absent = no filter
    var terms = [];   // global fuzzy-search terms (AND across all cells in a row)
    var openPop = null;
    var docBindTimer = null;
    var docListenerAttached = false;
    var viewportListenersAttached = false;
    var scrollHost = table.closest ? table.closest('.fp-xlsx-panes') : null;
    var searchObserver = null;

    // Cache each row's lowercased full text so the search stays cheap on big tables.
    var rowText = dataRows.map(function (row) { return row.textContent.toLowerCase(); });

    function clearDocBindTimer() {
      if (docBindTimer != null) {
        window.clearTimeout(docBindTimer);
        docBindTimer = null;
      }
    }

    function applyFilters() {
      var shown = 0;
      for (var i = 0; i < dataRows.length; i++) {
        var show = true, row = dataRows[i];
        for (var col in filters) {
          var cell = row.cells[col];
          if (!filters[col].has(cell ? cell.textContent : '')) { show = false; break; }
        }
        if (show && terms.length) {
          var hay = rowText[i];
          for (var t = 0; t < terms.length; t++) {
            if (hay.indexOf(terms[t]) < 0) { show = false; break; }
          }
        }
        row.style.display = show ? '' : 'none';
        if (show) shown++;
      }
      if (counter) counter.textContent = shown + ' / ' + dataRows.length + ' 行';
    }

    function distinct(col) {
      var seen = {}, out = [];
      for (var i = 0; i < dataRows.length; i++) {
        var cell = dataRows[i].cells[col];
        var v = cell ? cell.textContent : '';
        if (!Object.prototype.hasOwnProperty.call(seen, v)) { seen[v] = 1; out.push(v); }
      }
      return out.sort();
    }

    function onViewportChange() {
      if (openPop) closePop(false);
    }

    function closePop(restoreFocus) {
      clearDocBindTimer();
      if (docListenerAttached) {
        document.removeEventListener('mousedown', onDoc, true);
        docListenerAttached = false;
      }
      if (viewportListenersAttached) {
        if (scrollHost) scrollHost.removeEventListener('scroll', onViewportChange);
        window.removeEventListener('resize', onViewportChange);
        viewportListenersAttached = false;
      }
      if (!openPop) return;
      var trigger = openPop._btn;
      openPop.remove(); openPop = null;
      document.removeEventListener('keydown', onPopKey, true);
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger.isConnected) trigger.focus();
      }
    }
    function onDoc(e) {
      if (!openPop || !table.isConnected) {
        closePop(false);
        return;
      }
      if (!openPop.contains(e.target) && !e.target.classList.contains('fp-colfilter-btn')) closePop(false);
    }
    function onPopKey(e) {
      if (!openPop || !table.isConnected) {
        closePop(false);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePop(true);
      }
    }

    var disposeFilter = function () {
      closePop(false);
      if (searchObserver) {
        searchObserver.disconnect();
        searchObserver = null;
      }
    };
    table.__fpColFilterDispose = disposeFilter;
    var xlsxWrap = table.closest ? table.closest('.fp-xlsx-wrap') : null;
    if (xlsxWrap) {
      if (!Array.isArray(xlsxWrap.__fpXlsxDisposers)) xlsxWrap.__fpXlsxDisposers = [];
      xlsxWrap.__fpXlsxDisposers.push(disposeFilter);
      xlsxWrap.__fpXlsxDispose = function () {
        if (!Array.isArray(xlsxWrap.__fpXlsxDisposers)) return;
        xlsxWrap.__fpXlsxDisposers.forEach(function (fn) {
          try { fn(); } catch (_) { /* ignore */ }
        });
      };
    }

    function openFilter(col, btn) {
      var reopen = openPop && openPop._col === col;
      closePop(false);
      if (reopen) return; // clicking the same button toggles it closed

      var values = distinct(col);
      var allowed = filters[col] || null; // null = all selected
      var pop = document.createElement('div');
      pop.className = 'fp-colfilter-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', btn.getAttribute('aria-label') || '筛选此列');
      pop._col = col;
      pop._btn = btn;

      var search = document.createElement('input');
      search.type = 'search';
      search.className = 'fp-colfilter-search';
      search.placeholder = '搜索…';
      search.setAttribute('aria-label', '搜索筛选值');
      pop.appendChild(search);

      var list = document.createElement('div');
      list.className = 'fp-colfilter-list';
      pop.appendChild(list);

      var allCb = document.createElement('input'); allCb.type = 'checkbox'; allCb.checked = !allowed;
      var allText = document.createTextNode('（全选）');
      var allLabel = document.createElement('label');
      allLabel.className = 'fp-colfilter-item fp-colfilter-all';
      allLabel.appendChild(allCb); allLabel.appendChild(allText);
      list.appendChild(allLabel);

      var itemCbs = [];
      values.forEach(function (v) {
        var cb = document.createElement('input'); cb.type = 'checkbox';
        cb.checked = !allowed || allowed.has(v); cb.value = v;
        var label = document.createElement('label');
        label.className = 'fp-colfilter-item';
        label.appendChild(cb);
        label.appendChild(document.createTextNode(v === '' ? '（空）' : v));
        list.appendChild(label);
        itemCbs.push(cb);
      });

      var foot = document.createElement('div');
      foot.className = 'fp-colfilter-foot';
      var resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'fp-colfilter-reset';
      resetBtn.textContent = '重置筛选';
      foot.appendChild(resetBtn);
      pop.appendChild(foot);

      function visibleCbs() {
        return itemCbs.filter(function (c) { return c.parentNode.style.display !== 'none'; });
      }
      function syncAllState() {
        var vis = visibleCbs();
        if (!vis.length) {
          allCb.checked = false;
          allCb.indeterminate = false;
        } else {
          var checkedCount = vis.filter(function (c) { return c.checked; }).length;
          allCb.checked = checkedCount === vis.length;
          allCb.indeterminate = checkedCount > 0 && checkedCount < vis.length;
        }
        resetBtn.disabled = !filters[col] && !search.value;
      }
      function commit() {
        var checked = itemCbs.filter(function (c) { return c.checked; });
        if (checked.length === itemCbs.length) { delete filters[col]; btn.classList.remove('active'); }
        else { filters[col] = new Set(checked.map(function (c) { return c.value; })); btn.classList.add('active'); }
        applyFilters();
        syncAllState();
      }
      itemCbs.forEach(function (c) {
        c.addEventListener('change', function () {
          commit();
        });
      });
      allCb.addEventListener('change', function () {
        var nextChecked = allCb.checked;
        visibleCbs().forEach(function (c) { c.checked = nextChecked; });
        commit();
      });
      search.addEventListener('input', function () {
        var q = search.value.toLowerCase();
        itemCbs.forEach(function (c) {
          c.parentNode.style.display = c.value.toLowerCase().indexOf(q) >= 0 ? '' : 'none';
        });
        allText.nodeValue = q ? '（全选匹配项）' : '（全选）';
        syncAllState();
      });
      resetBtn.addEventListener('click', function () {
        search.value = '';
        allText.nodeValue = '（全选）';
        itemCbs.forEach(function (c) {
          c.parentNode.style.display = '';
          c.checked = true;
        });
        commit();
      });
      syncAllState();

      document.body.appendChild(pop);
      var r = btn.getBoundingClientRect();
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
      pop.style.top = Math.max(8, Math.min(r.bottom + 2, window.innerHeight - pop.offsetHeight - 8)) + 'px';
      openPop = pop;
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('keydown', onPopKey, true);
      if (scrollHost) scrollHost.addEventListener('scroll', onViewportChange, { passive: true });
      window.addEventListener('resize', onViewportChange);
      viewportListenersAttached = true;
      clearDocBindTimer();
      docBindTimer = window.setTimeout(function () {
        docBindTimer = null;
        if (!openPop || openPop !== pop || !table.isConnected) return;
        document.addEventListener('mousedown', onDoc, true);
        docListenerAttached = true;
      }, 0);
      search.focus();
    }

    for (var c = 0; c < header.cells.length; c++) {
      (function (col) {
        var colLabel = (header.cells[col].textContent || '').trim() || ('第 ' + (col + 1) + ' 列');
        var btn = document.createElement('span');
        btn.className = 'fp-colfilter-btn';
        btn.setAttribute('role', 'button');
        btn.tabIndex = 0;
        btn.setAttribute('aria-haspopup', 'dialog');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-label', '筛选 ' + colLabel);
        btn.textContent = '▾';
        btn.title = '筛选此列';
        btn.addEventListener('click', function (e) { e.stopPropagation(); openFilter(col, btn); });
        btn.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            openFilter(col, btn);
          }
        });
        header.cells[col].appendChild(btn);
      })(c);
    }

    // Global fuzzy search bar — matches whole rows; whitespace splits into AND terms.
    var bar = document.createElement('div');
    bar.className = 'fp-table-search';
    var input = document.createElement('input');
    input.className = 'fp-table-search-input';
    input.type = 'search';
    input.placeholder = '搜索全表…（空格分隔多个关键词）';
    input.setAttribute('aria-label', '搜索表格内容');
    var counter = document.createElement('span');
    counter.className = 'fp-table-search-count';
    counter.textContent = dataRows.length + ' / ' + dataRows.length + ' 行';
    bar.appendChild(input);
    bar.appendChild(counter);
    input.addEventListener('input', function () {
      terms = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      applyFilters();
    });
    table.parentNode.insertBefore(bar, table);
    function syncStickyHeadOffset() {
      var h = bar.getBoundingClientRect ? Math.round(bar.getBoundingClientRect().height) : 0;
      if (h > 0) table.style.setProperty('--fp-table-search-h', h + 'px');
    }
    syncStickyHeadOffset();
    if (typeof window.ResizeObserver === 'function') {
      searchObserver = new window.ResizeObserver(syncStickyHeadOffset);
      searchObserver.observe(bar);
    }
  }

  // Keep both text layout and syntax highlighting bounded for generated files.
  function _renderPagedCode(wrap, pre, code, lineNums, content, targetLine) {
    var pages = [], at = 0, line = 1, page = 0, targetOffset = 0;
    for (var n = 1; n < targetLine; n++) {
      var newline = content.indexOf('\n', targetOffset);
      if (newline < 0) break;
      targetOffset = newline + 1;
    }
    while (at < content.length) {
      var chunk = content.slice(at, at + 4000);
      // Prefer a line boundary; a long line still has a hard character limit.
      var lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline >= 0 && at + chunk.length < content.length) chunk = chunk.slice(0, lastNewline + 1);
      if (/[\uD800-\uDBFF]/.test(chunk.slice(-1)) && at + chunk.length < content.length) chunk = chunk.slice(0, -1);
      pages.push({ offset: at, line: line });
      if (at <= targetOffset) page = pages.length - 1;
      at += chunk.length;
      line += chunk.split('\n').length - 1;
    }
    var bar = document.createElement('div');
    bar.className = 'fp-code-pages';
    var label = document.createElement('span');
    label.setAttribute('role', 'status');
    function showPage() {
      var start = pages[page].offset;
      var end = page + 1 < pages.length ? pages[page + 1].offset : content.length;
      var chunk = content.slice(start, end);
      wrap.__fpCodeOffset = start;
      code.textContent = chunk;
      var count = chunk.split('\n').length - (end < content.length && chunk.endsWith('\n') ? 1 : 0);
      wrap.__fpStartLine = pages[page].line;
      wrap.__fpLineCount = count;
      lineNums.textContent = Array.from({ length: count }, function (_, i) { return pages[page].line + i; }).join('\n');
      label.textContent = '分段纯文本 · 字符 ' + (start + 1) + '–' + end + ' / ' + content.length;
      prev.disabled = page === 0;
      next.disabled = page === pages.length - 1;
      wrap.scrollTop = 0;
      code.scrollLeft = 0;
    }
    function control(text, step) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.setAttribute('aria-label', text);
      b.addEventListener('click', function () { page += step; showPage(); });
      return b;
    }
    var prev = control('上一段', -1), next = control('下一段', 1);
    wrap.__fpRestoreCodeOffset = function (offset) {
      page = 0;
      while (page + 1 < pages.length && pages[page + 1].offset <= offset) page++;
      showPage();
    };
    bar.append(label, prev, next);
    wrap.insertBefore(bar, pre);
    showPage();
  }

  var MD_MAX_CHARS = 512 * 1024;
  var MD_MAX_LINES = 8000;
  var MD_MAX_LINE_LENGTH = 8000;
  var MD_PROGRESSIVE_CHARS = 24 * 1024;
  var MD_PROGRESSIVE_LINES = 400;
  var MD_INITIAL_SECTIONS = 2;
  var MD_INITIAL_CHARS = 18000;
  var MD_SECTION_SOFT_CHARS = 12000;
  var MD_SECTION_SOFT_LINES = 200;
  var MD_HIGHLIGHT_MAX_CHARS = 16384;
  var MD_HIGHLIGHT_MAX_LINE = 2000;

  function _needsTextPaging(content) {
    if (content.length > 65536) return true;
    var lines = content.split('\n');
    return lines.length > 1000 || lines.some(function (line) { return line.length > 4000; });
  }

  function _needsMarkdownPaging(content) {
    if (content.length > MD_MAX_CHARS) return true;
    var lineCount = 1, pos = 0, len = content.length;
    while (pos <= len) {
      var nl = content.indexOf('\n', pos);
      var end = nl < 0 ? len : nl;
      if (end - pos > MD_MAX_LINE_LENGTH) return true;
      if (nl < 0) break;
      lineCount++;
      if (lineCount > MD_MAX_LINES) return true;
      pos = nl + 1;
    }
    return false;
  }

  function _canHighlightMarkdownCode(str) {
    if (!str || str.length > MD_HIGHLIGHT_MAX_CHARS) return false;
    var pos = 0, len = str.length;
    while (pos <= len) {
      var nl = str.indexOf('\n', pos);
      var end = nl < 0 ? len : nl;
      if (end - pos > MD_HIGHLIGHT_MAX_LINE) return false;
      if (nl < 0) break;
      pos = nl + 1;
    }
    return true;
  }

  function _stripInlineMarkdownForHeading(text) {
    return String(text || '')
      .replace(/[ \t]+#+[ \t]*$/, '')
      .replace(/<br[ \t]*\/?>/gi, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[#?([^\]]+)\]\]/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/(\*\*|__|~~|==)(.+?)\1/g, '$2')
      .replace(/(\*|_)(.+?)\1/g, '$2')
      .replace(/\\([\\`*_{}\[\]()#+\-.!>~=|])/g, '$1')
      .trim();
  }

  function _splitMarkdownSections(bodyText, baseLineOffset) {
    baseLineOffset = baseLineOffset || 0;
    var lines = String(bodyText || '').split(/\r?\n/);
    var sections = [];
    var references = {};
    var slugCounts = {};
    var startLine = 0;
    var curChars = 0;
    var curLines = 0;
    var hasContent = false;
    var curHeadings = [];
    var curTitle = '';
    var curTitleLevel = 0;
    var curTitleId = '';
    var fenceChar = '';
    var fenceLen = 0;
    var inMath = false;
    var svgDepth = 0;
    var inHtmlComment = false;
    var tableDepth = 0;
    var detailsDepth = 0;

    function pushSection(endLine) {
      if (endLine <= startLine) return;
      var secLines = lines.slice(startLine, endLine);
      var text = secLines.join('\n');
      sections.push({
        index: sections.length,
        lines: secLines,
        text: text,
        lineOffset: baseLineOffset + startLine,
        lineCount: secLines.length,
        charCount: text.length,
        headings: curHeadings,
        title: curTitle,
        titleLevel: curTitleLevel,
        titleId: curTitleId,
      });
      startLine = endLine;
      curChars = 0;
      curLines = 0;
      hasContent = false;
      curHeadings = [];
      curTitle = '';
      curTitleLevel = 0;
      curTitleId = '';
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (fenceChar) {
        var closeMatch = /^ {0,3}([`~]+)[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1].charAt(0) === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
        }
        curChars += line.length + 1;
        curLines++;
        if (line.trim()) hasContent = true;
        continue;
      }

      var openFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openFence && (openFence[1].charAt(0) !== '`' || openFence[2].indexOf('`') < 0)) {
        fenceChar = openFence[1].charAt(0);
        fenceLen = openFence[1].length;
        curChars += line.length + 1;
        curLines++;
        hasContent = true;
        continue;
      }

      if (/^ {0,3}\$\$[ \t]*$/.test(line)) {
        inMath = !inMath;
        curChars += line.length + 1;
        curLines++;
        hasContent = true;
        continue;
      }

      if (!inMath) {
        if (inHtmlComment) {
          if (line.indexOf('-->') >= 0) inHtmlComment = false;
          curChars += line.length + 1;
          curLines++;
          continue;
        }
        if (/^ {0,3}<!--/.test(line) && line.indexOf('-->', line.indexOf('<!--') + 4) < 0) {
          inHtmlComment = true;
          curChars += line.length + 1;
          curLines++;
          continue;
        }
        if (svgDepth > 0 || /^ {0,3}<svg(?=\s|>|\/|$)/i.test(line)) {
          var svgOpens = (line.match(/<svg(?=\s|>|\/|$)/gi) || []).length;
          var svgSelfCloses = (line.match(/<svg\b(?:"[^"]*"|'[^']*'|[^>"'])*\/>/gi) || []).length;
          var svgCloses = (line.match(/<\/svg\s*>/gi) || []).length;
          svgDepth = Math.max(0, svgDepth + svgOpens - svgSelfCloses - svgCloses);
          if (svgDepth > 0) {
            curChars += line.length + 1;
            curLines++;
            if (line.trim()) hasContent = true;
            continue;
          }
        }
        if (tableDepth > 0 || detailsDepth > 0 || /<(?:table|details)(?=\s|>|\/|$)/i.test(line)) {
          var noCodeLine = line.replace(/`+[^`\n]*`+/g, '');
          var tblOpens = (noCodeLine.match(/<table(?=\s|>|\/|$)/gi) || []).length;
          var tblCloses = (noCodeLine.match(/<\/table\s*>/gi) || []).length;
          tableDepth = Math.max(0, tableDepth + tblOpens - tblCloses);
          var detOpens = (noCodeLine.match(/<details(?=\s|>|\/|$)/gi) || []).length;
          var detCloses = (noCodeLine.match(/<\/details\s*>/gi) || []).length;
          detailsDepth = Math.max(0, detailsDepth + detOpens - detCloses);
        }

        var refMatch = /^ {0,3}\[([^\]]+)\]:[ \t]*<?(\S+?)>?(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/.exec(line);
        if (refMatch) {
          var refKey = refMatch[1].trim().replace(/\s+/g, ' ').toUpperCase();
          if (refKey && !(refKey in references)) {
            references[refKey] = {
              href: refMatch[2],
              title: refMatch[3] != null ? refMatch[3] : (refMatch[4] != null ? refMatch[4] : (refMatch[5] || '')),
            };
          }
        }

        var headingMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
        if (headingMatch) {
          var level = headingMatch[1].length;
          if (hasContent && svgDepth === 0 && tableDepth === 0 && detailsDepth === 0
              && (level <= 2 || (level === 3 && (curChars >= MD_SECTION_SOFT_CHARS || curLines >= MD_SECTION_SOFT_LINES)))) {
            pushSection(i);
          }
          var cleanHeading = _stripInlineMarkdownForHeading(headingMatch[2] || '');
          var normalized = _normalizeMarkdownHeading(cleanHeading);
          var baseSlug = _markdownHeadingSlug(cleanHeading);
          var count = slugCounts[baseSlug] || 0;
          slugCounts[baseSlug] = count + 1;
          var id = count === 0 ? baseSlug : baseSlug + '-' + count;
          curHeadings.push({
            level: level,
            text: cleanHeading,
            normalized: normalized,
            slug: baseSlug,
            id: id,
          });
          if (!curTitle && cleanHeading) {
            curTitle = cleanHeading;
            curTitleLevel = level;
            curTitleId = id;
          }
          curChars += line.length + 1;
          curLines++;
          hasContent = true;
          continue;
        }
      }

      curChars += line.length + 1;
      curLines++;
      if (line.trim()) hasContent = true;

      if (!inMath && !inHtmlComment && svgDepth === 0 && tableDepth === 0 && detailsDepth === 0 && hasContent && !line.trim()
          && (curChars >= MD_SECTION_SOFT_CHARS || curLines >= MD_SECTION_SOFT_LINES)
          && i + 1 < lines.length) {
        var nextLine = lines[i + 1];
        if (nextLine.trim()
            && !/^[ \t>|]/.test(nextLine)
            && !/^=+|^-{2,}[ \t]*$/.test(nextLine)
            && !/^(?:[-+*]|\d+[.)])[ \t]/.test(nextLine)) {
          pushSection(i + 1);
        }
      }
    }

    pushSection(lines.length);
    return { sections: sections, references: references, totalLines: lines.length };
  }

  function _scrollCodeLine(wrap, rawLine) {
    var lineNo = Number(rawLine);
    if (!wrap || !Number.isFinite(lineNo) || lineNo <= 1) return false;
    var lineNums = wrap.querySelector('.fp-line-numbers');
    var startLine = Number(wrap.__fpStartLine) || 1;
    var lineCount = Number(wrap.__fpLineCount) || 0;
    if (!lineCount && lineNums) {
      var txt = lineNums.textContent || '';
      lineCount = txt ? txt.split('\n').length : 0;
    }
    var offsetLines = Math.max(0, lineNo - startLine);
    var per = 0;
    try {
      if (lineNums && lineNums.scrollHeight > 0 && lineCount > 0) {
        per = lineNums.scrollHeight / lineCount;
      }
      if (!(per > 0 && isFinite(per))) {
        var pre = wrap.querySelector('pre');
        var cs = pre && window.getComputedStyle ? window.getComputedStyle(pre) : null;
        var lh = cs ? parseFloat(cs.lineHeight) : NaN;
        if (lh > 0 && isFinite(lh)) {
          per = lh;
        } else {
          var fs = cs ? parseFloat(cs.fontSize) : NaN;
          per = (fs > 0 && isFinite(fs)) ? fs * 1.7 : 22.1;
        }
      }
      if (per > 0 && isFinite(per)) {
        wrap.scrollTop = Math.max(0, Math.round(offsetLines * per - (wrap.clientHeight || 0) / 3));
        return true;
      }
    } catch (_e) { /* ignore */ }
    return false;
  }

  function _renderCode(body, content, language, targetLine, forcePaging) {
    _disposePreview(body);
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-code-wrap';
    wrap.__fpCodeLive = true;

    var lineNums = document.createElement('div');
    lineNums.className = 'fp-line-numbers';

    var pre = document.createElement('pre');
    var code = document.createElement('code');
    pre.appendChild(lineNums);
    pre.appendChild(code);
    wrap.appendChild(pre);
    body.appendChild(wrap);
    if (forcePaging || _needsTextPaging(content)) {
      _renderPagedCode(wrap, pre, code, lineNums, content, targetLine);
      if (targetLine && targetLine > 1 && wrap.isConnected) {
        _scrollCodeLine(wrap, targetLine);
      }
      return;
    }
    var lines = content.split('\n');
    wrap.__fpStartLine = 1;
    wrap.__fpLineCount = lines.length;
    lineNums.textContent = lines.map(function (_, i) { return i + 1; }).join('\n');
    code.textContent = content;

    var mdVendor = window.AnymuxMarkdown && window.AnymuxMarkdown.VENDOR;
    var hljsVendor = (mdVendor && mdVendor.hljs) || '/vendor/markdown/highlight.min.js';
    _loadCSS(CDN.hljsCss).catch(function () { /* optional */ });
    _loadScriptWithFallback(hljsVendor, CDN.hljs)
      .then(function () {
        if (!wrap.__fpCodeLive) return;
        // highlight.js logs an error for a language it lacks before throwing: ask first.
        if (window.hljs && language && window.hljs.getLanguage(language)) {
          try {
            var result = window.hljs.highlight(content, { language: language, ignoreIllegals: true });
            code.innerHTML = result.value;
          } catch (_) {
            window.hljs.highlightElement(code);
          }
        } else if (window.hljs) {
          window.hljs.highlightElement(code);
        }
      })
      .catch(function () { /* highlight failed — show plain text */ });

    // Best-effort jump to a target line (from path:line:col). Detached renders
    // defer scrolling until after commit() attaches the body to the live DOM.
    if (targetLine && targetLine > 1 && wrap.isConnected) {
      _scrollCodeLine(wrap, targetLine);
    }
  }

  function _normalizeMarkdownHeading(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function _markdownHeadingSlug(text) {
    var slug = _normalizeMarkdownHeading(text)
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return slug || 'section';
  }

  function _wikilinkHtml(target, label, hasAlias) {
    target = String(target || '').trim();
    var display = String(label || '').trim();
    if (target.charAt(0) === '#' && target.length > 1) {
      var heading = target.slice(1).trim();
      if (!display || !hasAlias) display = heading;
      return '<a class="fp-wikilink fp-wikilink-heading" href="#' + _escapeHtml(_markdownHeadingSlug(heading))
        + '" data-fp-heading-target="' + _escapeHtml(heading) + '">' + _escapeHtml(display) + '</a>';
    }
    var hashAt = target.indexOf('#');
    var path = hashAt >= 0 ? target.slice(0, hashAt) : target;
    var fragment = hashAt >= 0 ? target.slice(hashAt + 1) : '';
    var lastSeg = path.split('/').pop() || '';
    if (path && lastSeg.indexOf('.') < 0) path += '.md';
    var href = path + (fragment ? '#' + fragment : '');
    return '<a class="fp-wikilink fp-wikilink-file" href="' + _escapeHtml(href) + '"'
      + ' title="文档链接: ' + _escapeHtml(target) + '">'
      + _escapeHtml(display || target) + '</a>';
  }

  function _decodeMarkdownPart(value) {
    try { return decodeURIComponent(value); } catch (_) { return null; }
  }

  function _encodedFileURLPath(absPath) {
    return String(absPath || '').split('/').map(function (part, index) {
      return index === 0 ? '' : encodeURIComponent(part);
    }).join('/');
  }

  function _resolveMarkdownHref(sourceAbsPath, rawHref) {
    var href = String(rawHref || '').trim();
    if (!href) return { kind: 'blocked' };

    if (href.charAt(0) === '#') {
      var localHeading = _decodeMarkdownPart(href.slice(1));
      return localHeading === null ? { kind: 'blocked' }
        : { kind: 'heading', headingRef: localHeading };
    }

    if (/^\/\//.test(href)) return { kind: 'web', href: 'https:' + href };
    var scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href);
    if (scheme) {
      return /^https?$/i.test(scheme[1]) ? { kind: 'web', href: href } : { kind: 'blocked' };
    }

    if (typeof sourceAbsPath !== 'string' || sourceAbsPath.charAt(0) !== '/') {
      return { kind: 'blocked' };
    }

    try {
      var origin = 'https://file-preview.invalid';
      var target = new URL(href, origin + _encodedFileURLPath(sourceAbsPath));
      if (target.origin !== origin) {
        return /^https?:$/i.test(target.protocol) ? { kind: 'web', href: target.href } : { kind: 'blocked' };
      }
      var path = _decodeMarkdownPart(target.pathname);
      var headingRef = _decodeMarkdownPart(target.hash ? target.hash.slice(1) : '');
      if (path === null || headingRef === null) return { kind: 'blocked' };
      if (path === sourceAbsPath) return { kind: 'heading', headingRef: headingRef };
      return { kind: 'file', path: path, headingRef: headingRef || null };
    } catch (_) {
      return { kind: 'blocked' };
    }
  }

  function _clearMarkdownJumpState(wrap) {
    if (!wrap) return;
    if (wrap.__fpJumpHighlightTimer) {
      clearTimeout(wrap.__fpJumpHighlightTimer);
      wrap.__fpJumpHighlightTimer = null;
    }
    if (typeof wrap.__fpCancelJumpSettle === 'function') {
      wrap.__fpCancelJumpSettle();
    }
  }

  function _highlightMarkdownTarget(wrap, target) {
    if (!wrap || !target || !target.classList) return;
    if (wrap.__fpJumpHighlightTimer) {
      clearTimeout(wrap.__fpJumpHighlightTimer);
      wrap.__fpJumpHighlightTimer = null;
    }
    var hadHighlight = target.classList.contains('fp-md-jump-highlight');
    wrap.querySelectorAll('.fp-md-jump-highlight').forEach(function (node) {
      if (node !== target) node.classList.remove('fp-md-jump-highlight');
    });
    if (hadHighlight && typeof target.getAnimations === 'function') {
      target.getAnimations({ subtree: true }).forEach(function (anim) {
        try { anim.currentTime = 0; anim.play(); } catch (_) {}
      });
    } else if (hadHighlight && typeof target.animate === 'function') {
      target.animate([{ opacity: 0.65 }, { opacity: 1 }], { duration: 280, easing: 'ease-out' });
    }
    target.classList.add('fp-md-jump-highlight');
    wrap.__fpJumpHighlightTimer = setTimeout(function () {
      wrap.__fpJumpHighlightTimer = null;
      if (target.classList) target.classList.remove('fp-md-jump-highlight');
    }, 2400);
  }

  function _scrollMarkdownTarget(wrap, target) {
    if (!wrap || !target) return;
    try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    _highlightMarkdownTarget(wrap, target);

    var scrollRoot = _markdownScrollRoot(wrap) || wrap;
    if (typeof wrap.__fpCancelJumpSettle === 'function') {
      wrap.__fpCancelJumpSettle();
    }

    if (scrollRoot && scrollRoot.clientHeight > 0 && target.getBoundingClientRect && scrollRoot.getBoundingClientRect) {
      var inlineOutline = wrap.querySelector('.fp-md-outline');
      var barEl = inlineOutline ? (inlineOutline.querySelector('.fp-md-outline-toggle') || inlineOutline) : null;
      var barH = barEl ? ((barEl.getBoundingClientRect && barEl.getBoundingClientRect().height) || barEl.offsetHeight || 40) : 0;
      var clearance = inlineOutline ? Math.ceil(barH) + 28 : 20;

      var align = function (threshold) {
        if (!wrap.__fpMarkdownLive || !target.isConnected || !scrollRoot.isConnected) return;
        var delta = target.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top - clearance;
        if (Math.abs(delta) > (threshold || 0)) {
          scrollRoot.scrollTop = Math.max(0, Math.round(scrollRoot.scrollTop + delta));
        }
      };

      align(0);
      if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();

      var settled = false;
      var rafId = null;
      var timerId = null;
      var finalTimerId = null;
      var cancel = function () {
        if (settled) return;
        settled = true;
        scrollRoot.removeEventListener('wheel', cancel);
        scrollRoot.removeEventListener('pointerdown', cancel);
        scrollRoot.removeEventListener('touchstart', cancel);
        scrollRoot.removeEventListener('keydown', cancel);
        if (rafId != null && window.cancelAnimationFrame) window.cancelAnimationFrame(rafId);
        if (timerId != null) clearTimeout(timerId);
        if (finalTimerId != null) clearTimeout(finalTimerId);
        if (wrap.__fpOnSectionMounted === onSectionMounted) wrap.__fpOnSectionMounted = null;
        if (wrap.__fpCancelJumpSettle === cancel) wrap.__fpCancelJumpSettle = null;
      };
      var onSectionMounted = function () {
        if (!settled) {
          align(4);
          if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();
        }
      };

      wrap.__fpOnSectionMounted = onSectionMounted;
      wrap.__fpCancelJumpSettle = cancel;
      scrollRoot.addEventListener('wheel', cancel, { passive: true, once: true });
      scrollRoot.addEventListener('pointerdown', cancel, { passive: true, once: true });
      scrollRoot.addEventListener('touchstart', cancel, { passive: true, once: true });
      scrollRoot.addEventListener('keydown', cancel, { passive: true, once: true });
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(function () {
          rafId = null;
          align(4);
          if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();
        });
      }
      timerId = setTimeout(function () {
        timerId = null;
        align(4);
        if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();
      }, 120);
      finalTimerId = setTimeout(function () {
        finalTimerId = null;
        align(4);
        if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();
        cancel();
      }, 350);
      return;
    }

    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    if (typeof wrap.__fpSyncOutlineActive === 'function') wrap.__fpSyncOutlineActive();
  }

  function _scrollMarkdownHeading(wrap, raw) {
    if (!wrap) return false;
    var headingRef = String(raw || '');
    try { headingRef = decodeURIComponent(headingRef); } catch (_) { /* already decoded */ }
    var strippedRef = headingRef.replace(/^user-content-/i, '');
    if (typeof wrap.__fpEnsureHeadingRendered === 'function') {
      wrap.__fpEnsureHeadingRendered(strippedRef || headingRef);
      if (strippedRef !== headingRef) wrap.__fpEnsureHeadingRendered(headingRef);
    }
    var headings = Array.prototype.slice.call(wrap.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    var normalized = _normalizeMarkdownHeading(strippedRef || headingRef);
    var target = null;
    for (var k = 0; k < headings.length; k++) {
      if (headings[k].id && (headings[k].id === headingRef || headings[k].id === strippedRef)) {
        target = headings[k];
        break;
      }
    }
    if (!target) {
      for (var i = 0; i < headings.length; i++) {
        if (_normalizeMarkdownHeading(headings[i].textContent) === normalized) {
          target = headings[i];
          break;
        }
      }
    }
    if (!target) {
      var slug = _markdownHeadingSlug(strippedRef || headingRef);
      for (var j = 0; j < headings.length; j++) {
        if (headings[j].id === slug) { target = headings[j]; break; }
      }
    }
    if (!target && headingRef) {
      var loweredRef = (strippedRef || headingRef).toLowerCase();
      var anchors = Array.prototype.slice.call(wrap.querySelectorAll('[data-fp-anchor]'));
      for (var a = 0; a < anchors.length; a++) {
        var anchorVal = anchors[a].getAttribute('data-fp-anchor') || '';
        var anchorStripped = anchorVal.replace(/^user-content-/i, '');
        if (anchorVal === headingRef || anchorVal === strippedRef || anchorStripped.toLowerCase() === loweredRef) {
          target = anchors[a];
          break;
        }
      }
    }
    if (!target && strippedRef.toLowerCase() === 'top') {
      var scrollRoot = _markdownScrollRoot(wrap) || wrap;
      scrollRoot.scrollTop = 0;
      return true;
    }
    if (!target) return false;
    _scrollMarkdownTarget(wrap, target);
    return true;
  }

  function _scrollMarkdownLine(wrap, rawLine) {
    var lineNo = Number(rawLine);
    if (!wrap || !Number.isFinite(lineNo) || lineNo < 1) return false;
    if (typeof wrap.__fpEnsureLineRendered === 'function') {
      wrap.__fpEnsureLineRendered(lineNo);
    }
    var blocks = Array.prototype.slice.call(wrap.querySelectorAll('[data-fp-source-line]'));
    if (!blocks.length) return false;
    var best = null;
    var bestLine = -1;
    for (var i = 0; i < blocks.length; i++) {
      var n = Number(blocks[i].getAttribute('data-fp-source-line') || 0);
      if (!Number.isFinite(n) || n < 1) continue;
      if (n <= lineNo && n >= bestLine) {
        best = blocks[i];
        bestLine = n;
      }
    }
    if (!best) best = blocks[0];
    _scrollMarkdownTarget(wrap, best);
    return true;
  }

  function _prepareMarkdownNavigation(wrap, sourceAbsPath, paneId, options) {
    if (!wrap) return;
    if (!options || !options.skipHeadingIds) {
      var headings = Array.prototype.slice.call(wrap.querySelectorAll('h1, h2, h3, h4, h5, h6'));
      var ids = {};
      headings.forEach(function (heading) {
        var base = _markdownHeadingSlug(heading.textContent);
        var count = ids[base] || 0;
        ids[base] = count + 1;
        heading.id = count === 0 ? base : base + '-' + count;
        heading.setAttribute('tabindex', '-1');
      });
    }
    if (wrap.__fpNavBound) return;
    wrap.__fpNavBound = true;

    wrap.addEventListener('click', function (event) {
      var link = event.target.closest && event.target.closest('a[href]');
      if (!link || !wrap.contains(link)) return;
      var resolved = _resolveMarkdownHref(sourceAbsPath, link.getAttribute('href'));
      event.preventDefault();
      if (resolved.kind === 'heading') {
        var heading = link.getAttribute('data-fp-heading-target') || resolved.headingRef;
        if (!_scrollMarkdownHeading(wrap, heading)) {
          _notifyFailure('未找到标题：' + heading);
        }
      } else if (resolved.kind === 'file') {
        openFile(resolved.path, paneId || _currentPaneId, { markdownFragment: resolved.headingRef, source: _currentSource });
      } else if (resolved.kind === 'web') {
        _openWeb(resolved.href);
      } else if (resolved.kind === 'blocked') {
        _notifyFailure('已阻止不安全链接：' + link.getAttribute('href'));
      }
    });
  }

  // Strict allowlist sanitizer for GitHub-flavored HTML in Markdown previews.
  // Internal rules emit trusted tokens stamped with _TRUSTED_HTML_META so their
  // pre-sanitized markup (e.g. embedded SVGs, Obsidian chips) bypasses stripping,
  // while all user-supplied HTML is rebuilt tag-by-tag and unknown/unsafe tags
  // remain escaped as literal text.
  var _TRUSTED_HTML_META = Object.freeze({ fpTrustedHtml: true });
  var _GH_HTML_TAGS = new Set([
    'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big', 'blockquote',
    'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details',
    'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main',
    'mark', 'nav', 'ol', 'p', 'picture', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp',
    'section', 'small', 'source', 'span', 'strike', 'strong', 'sub', 'summary', 'sup',
    'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'tt', 'u', 'ul', 'var',
    'wbr',
  ]);
  var _GH_VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'source', 'wbr']);
  var _GH_ALIGN_TAGS = new Set([
    'article', 'blockquote', 'caption', 'col', 'colgroup', 'details', 'div', 'figcaption',
    'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'ol',
    'p', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
  ]);
  var _GH_VALIGN_TAGS = new Set(['col', 'colgroup', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr']);
  var _GH_WIDTH_TAGS = new Set(['col', 'colgroup', 'table', 'td', 'th']);
  var _GH_CITE_TAGS = new Set(['blockquote', 'del', 'ins', 'q']);
  var _htmlAttrTemplate = null;

  function _scanHtmlTagEnd(src, pos, limit) {
    while (pos < limit) {
      var ch = src.charCodeAt(pos);
      while (pos < limit && (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0c || ch === 0x0d)) {
        pos++;
        ch = src.charCodeAt(pos);
      }
      if (pos >= limit) return -1;
      if (ch === 0x3e) return pos + 1;
      if (ch === 0x2f) {
        pos++;
        while (pos < limit && (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09 || src.charCodeAt(pos) === 0x0a || src.charCodeAt(pos) === 0x0c || src.charCodeAt(pos) === 0x0d)) pos++;
        if (pos < limit && src.charCodeAt(pos) === 0x3e) return pos + 1;
        continue;
      }
      while (pos < limit) {
        ch = src.charCodeAt(pos);
        if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0c || ch === 0x0d || ch === 0x3d || ch === 0x2f || ch === 0x3e) break;
        pos++;
      }
      while (pos < limit && (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09 || src.charCodeAt(pos) === 0x0a || src.charCodeAt(pos) === 0x0c || src.charCodeAt(pos) === 0x0d)) pos++;
      if (pos < limit && src.charCodeAt(pos) === 0x3d) {
        pos++;
        while (pos < limit && (src.charCodeAt(pos) === 0x20 || src.charCodeAt(pos) === 0x09 || src.charCodeAt(pos) === 0x0a || src.charCodeAt(pos) === 0x0c || src.charCodeAt(pos) === 0x0d)) pos++;
        if (pos >= limit) return -1;
        var q = src.charCodeAt(pos);
        if (q === 0x22 || q === 0x27) {
          var endQ = src.indexOf(q === 0x22 ? '"' : "'", pos + 1);
          if (endQ < 0 || endQ >= limit) return -1;
          pos = endQ + 1;
        } else {
          while (pos < limit) {
            ch = src.charCodeAt(pos);
            if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0c || ch === 0x0d || ch === 0x3e) break;
            pos++;
          }
        }
      }
    }
    return -1;
  }

  function _parseHtmlTagElement(rawTag, tagLen) {
    if (typeof document === 'undefined') return null;
    var rest = rawTag.slice(1 + tagLen).replace(/(?:^|[\s"'])\/[ \t\r\n]*>$/, function (m) {
      return m.charAt(0) === '/' ? '>' : m.charAt(0) + '>';
    });
    if (rest.charAt(rest.length - 1) !== '>') return null;
    if (!_htmlAttrTemplate || _htmlAttrTemplate.ownerDocument !== document) {
      _htmlAttrTemplate = document.createElement('template');
    }
    _htmlAttrTemplate.innerHTML = '<span' + rest + '</span>';
    var el = _htmlAttrTemplate.content.firstElementChild;
    var ok = !!(el && el.tagName === 'SPAN' && _htmlAttrTemplate.content.childElementCount === 1 && el.childNodes.length === 0);
    _htmlAttrTemplate.innerHTML = '';
    return ok ? el : null;
  }

  function _parseSafeDimension(raw) {
    var value = String(raw || '').trim();
    var px = /^([1-9]\d*)(?:px)?$/i.exec(value);
    if (px) {
      var n = Number(px[1]);
      if (n >= 1 && n <= 4096) return { kind: 'px', value: String(n) };
      return null;
    }
    var pct = /^([1-9]\d?)%$|^100%$/.exec(value);
    if (pct) return { kind: 'pct', value: pct[0] };
    return null;
  }

  function _parseSrcsetCandidates(raw) {
    var text = String(raw || '').trim();
    if (!text) return null;
    var parts = /\s/.test(text) ? text.split(/\s*,\s+/) : [text];
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var item = parts[i].trim();
      if (!item) return null;
      var pieces = item.split(/\s+/);
      if (pieces.length > 2) return null;
      var url = pieces[0];
      var descriptor = pieces[1] || '';
      if (!url || /[\x00-\x1f\x7f]/.test(url)) return null;
      if (descriptor && !/^(?:[1-9]\d*(?:\.\d+)?x|[1-9]\d*w)$/.test(descriptor)) return null;
      out.push({ url: url, descriptor: descriptor });
    }
    return out.length ? out : null;
  }

  function _normalizeSourceMedia(raw) {
    var value = String(raw || '').trim();
    if (!value) return { media: '', colorScheme: '' };
    var scheme = /^\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)$/i.exec(value);
    if (scheme) {
      var s = scheme[1].toLowerCase();
      return { media: '(prefers-color-scheme: ' + s + ')', colorScheme: s };
    }
    var motion = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/i.exec(value);
    if (motion) {
      return { media: '(prefers-reduced-motion: ' + motion[1].toLowerCase() + ')', colorScheme: '' };
    }
    return null;
  }

  function _rebuildSafeImageTag(el) {
    var src = (el.getAttribute('src') || '').trim();
    if (!src || /[\x00-\x1f\x7f]/.test(src)) return null;
    var target = _resolveMarkdownHref('/__markdown__.md', src);
    if (target.kind !== 'file' && target.kind !== 'web') return null;
    var attrs = ' src="' + _escapeHtml(src) + '"';
    var styles = [];
    ['alt', 'title'].forEach(function (name) {
      if (el.hasAttribute(name)) attrs += ' ' + name + '="' + _escapeHtml(el.getAttribute(name)) + '"';
    });
    ['width', 'height'].forEach(function (name) {
      if (!el.hasAttribute(name)) return;
      var dim = _parseSafeDimension(el.getAttribute(name));
      if (!dim) return;
      if (dim.kind === 'px') attrs += ' ' + name + '="' + dim.value + '"';
      else styles.push(name + ':' + dim.value);
    });
    var align = (el.getAttribute('align') || '').trim().toLowerCase();
    if (/^(?:left|right|center|middle|top|bottom)$/.test(align)) attrs += ' align="' + align + '"';
    var valign = (el.getAttribute('valign') || '').trim().toLowerCase();
    if (/^(?:top|middle|bottom|baseline)$/.test(valign)) attrs += ' valign="' + valign + '"';
    var loading = (el.getAttribute('loading') || '').trim().toLowerCase();
    if (loading === 'lazy' || loading === 'eager') attrs += ' loading="' + loading + '"';
    if (styles.length) attrs += ' style="' + styles.join(';') + '"';
    return '<img' + attrs + '>';
  }

  function _rebuildSafeHtmlOpenTag(tag, rawTag) {
    var el = _parseHtmlTagElement(rawTag, tag.length);
    if (!el) return null;
    if (tag === 'img') return _rebuildSafeImageTag(el);
    if (tag === 'source') {
      var candidates = _parseSrcsetCandidates(el.getAttribute('srcset'));
      if (!candidates) return null;
      for (var i = 0; i < candidates.length; i++) {
        var resolved = _resolveMarkdownHref('/__markdown__.md', candidates[i].url);
        if (resolved.kind !== 'file' && resolved.kind !== 'web') return null;
      }
      var mediaInfo = _normalizeSourceMedia(el.getAttribute('media'));
      if (!mediaInfo) return null;
      var srcAttrs = '';
      if (mediaInfo.media) srcAttrs += ' media="' + mediaInfo.media + '"';
      if (mediaInfo.colorScheme) srcAttrs += ' data-fp-color-scheme="' + mediaInfo.colorScheme + '"';
      srcAttrs += ' srcset="' + _escapeHtml(candidates.map(function (c) {
        return c.descriptor ? (c.url + ' ' + c.descriptor) : c.url;
      }).join(', ')) + '"';
      var mime = (el.getAttribute('type') || '').trim().toLowerCase();
      if (/^image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml)$/.test(mime)) srcAttrs += ' type="' + mime + '"';
      return '<source' + srcAttrs + '>';
    }

    var attrs = '';
    var styles = [];
    if (tag !== 'br' && tag !== 'wbr') {
      if (el.hasAttribute('title')) attrs += ' title="' + _escapeHtml(el.getAttribute('title')) + '"';
      var dir = (el.getAttribute('dir') || '').trim().toLowerCase();
      if (tag === 'bdo' ? (dir === 'ltr' || dir === 'rtl') : (dir === 'ltr' || dir === 'rtl' || dir === 'auto')) {
        attrs += ' dir="' + dir + '"';
      }
      var lang = (el.getAttribute('lang') || '').trim();
      if (/^[A-Za-z0-9-]{1,35}$/.test(lang)) attrs += ' lang="' + lang + '"';
      var anchor = (el.getAttribute('id') || '').trim() || (tag === 'a' ? (el.getAttribute('name') || '').trim() : '');
      if (anchor && anchor.length <= 128 && !/[\x00-\x1f\x7f]/.test(anchor)) {
        attrs += ' data-fp-anchor="' + _escapeHtml(anchor) + '"';
      }
    }
    if (_GH_ALIGN_TAGS.has(tag)) {
      var align = (el.getAttribute('align') || '').trim().toLowerCase();
      if (/^(?:left|center|right|justify)$/.test(align)) attrs += ' align="' + align + '"';
    }
    if (_GH_VALIGN_TAGS.has(tag)) {
      var valign = (el.getAttribute('valign') || '').trim().toLowerCase();
      if (/^(?:top|middle|bottom|baseline)$/.test(valign)) attrs += ' valign="' + valign + '"';
    }
    if (_GH_WIDTH_TAGS.has(tag) && el.hasAttribute('width')) {
      var wDim = _parseSafeDimension(el.getAttribute('width'));
      if (wDim) styles.push('width:' + (wDim.kind === 'px' ? (wDim.value + 'px') : wDim.value));
    }
    if (tag === 'a' && el.hasAttribute('href')) {
      var href = (el.getAttribute('href') || '').trim();
      if (href && !/[\x00-\x1f\x7f]/.test(href)) {
        var hrefTarget = _resolveMarkdownHref('/__markdown__.md', href);
        if (hrefTarget.kind === 'file' || hrefTarget.kind === 'web' || hrefTarget.kind === 'heading') {
          attrs += ' href="' + _escapeHtml(href) + '"';
        }
      }
    }
    if (tag === 'td' || tag === 'th') {
      ['colspan', 'rowspan'].forEach(function (name) {
        var rawSpan = (el.getAttribute(name) || '').trim();
        if (/^(?:[1-9]\d?|100)$/.test(rawSpan)) {
          attrs += ' ' + name + '="' + rawSpan + '"';
        }
      });
      if (tag === 'th') {
        var scope = (el.getAttribute('scope') || '').trim().toLowerCase();
        if (/^(?:row|col|rowgroup|colgroup)$/.test(scope)) attrs += ' scope="' + scope + '"';
      }
    }
    if ((tag === 'col' || tag === 'colgroup') && el.hasAttribute('span')) {
      var colSpan = (el.getAttribute('span') || '').trim();
      if (/^[1-9]\d*$/.test(colSpan) && Number(colSpan) <= 100) attrs += ' span="' + colSpan + '"';
    }
    if (tag === 'ol') {
      var start = (el.getAttribute('start') || '').trim();
      if (/^-?\d{1,6}$/.test(start)) attrs += ' start="' + start + '"';
      var listType = (el.getAttribute('type') || '').trim();
      if (/^[1aAiI]$/.test(listType)) attrs += ' type="' + listType + '"';
      if (el.hasAttribute('reversed')) attrs += ' reversed';
    }
    if (tag === 'li') {
      var liVal = (el.getAttribute('value') || '').trim();
      if (/^-?\d{1,6}$/.test(liVal)) attrs += ' value="' + liVal + '"';
    }
    if (tag === 'details' && el.hasAttribute('open')) attrs += ' open';
    if (_GH_CITE_TAGS.has(tag) && el.hasAttribute('cite')) {
      var cite = (el.getAttribute('cite') || '').trim();
      if (cite && !/[\x00-\x1f\x7f]/.test(cite)) {
        var citeTarget = _resolveMarkdownHref('/__markdown__.md', cite);
        if (citeTarget.kind === 'web') attrs += ' cite="' + _escapeHtml(citeTarget.href) + '"';
      }
    }
    if (tag === 'time' && el.hasAttribute('datetime')) {
      var dt = (el.getAttribute('datetime') || '').trim();
      if (/^[0-9TZ:.\s+-]{1,40}$/.test(dt)) attrs += ' datetime="' + _escapeHtml(dt) + '"';
    }
    if (styles.length) attrs += ' style="' + styles.join(';') + '"';
    return '<' + tag + attrs + '>';
  }

  function _sanitizeMarkdownHtmlFragment(raw) {
    var src = String(raw || '');
    if (src.indexOf('<') < 0) return src;
    var out = '';
    var pos = 0;
    var len = src.length;
    while (pos < len) {
      var lt = src.indexOf('<', pos);
      if (lt < 0) {
        out += src.slice(pos);
        break;
      }
      if (lt > pos) out += src.slice(pos, lt);

      if (src.slice(lt, lt + 4) === '<!--') {
        if (src.charAt(lt + 4) === '>') { pos = lt + 5; continue; }
        if (src.slice(lt + 4, lt + 6) === '->') { pos = lt + 6; continue; }
        var commentEnd = src.indexOf('-->', lt + 4);
        if (commentEnd >= 0) {
          pos = commentEnd + 3;
          continue;
        }
        out += '&lt;!--';
        pos = lt + 4;
        continue;
      }

      var slice = src.slice(lt, Math.min(len, lt + 64));
      var closeMatch = /^<\/([A-Za-z][A-Za-z0-9-]*)[ \t\r\n]*>/.exec(slice);
      if (closeMatch) {
        var closeTag = closeMatch[1].toLowerCase();
        if (_GH_HTML_TAGS.has(closeTag)) {
          if (!_GH_VOID_TAGS.has(closeTag)) out += '</' + closeTag + '>';
        } else {
          out += _escapeHtml(closeMatch[0]);
        }
        pos = lt + closeMatch[0].length;
        continue;
      }

      var openHead = /^<([A-Za-z][A-Za-z0-9-]*)(?=[ \t\r\n/>])/.exec(slice);
      if (openHead) {
        var tagEnd = _scanHtmlTagEnd(src, lt + openHead[0].length, len);
        if (tagEnd > lt) {
          var rawTag = src.slice(lt, tagEnd);
          var openTag = openHead[1].toLowerCase();
          var rebuilt = _GH_HTML_TAGS.has(openTag) ? _rebuildSafeHtmlOpenTag(openTag, rawTag) : null;
          out += rebuilt !== null ? rebuilt : _escapeHtml(rawTag);
          pos = tagEnd;
          continue;
        }
      }

      out += '&lt;';
      pos = lt + 1;
    }
    return out;
  }

  function _installMarkdownGithubHtml(md) {
    if (!md || !md.renderer) return;
    md.renderer.rules = md.renderer.rules || {};
    var renderSafeHtml = function (tokens, idx) {
      var token = tokens[idx];
      if (!token || !token.content) return '';
      if (token.meta === _TRUSTED_HTML_META) return token.content;
      return _sanitizeMarkdownHtmlFragment(token.content);
    };
    md.renderer.rules.html_block = renderSafeHtml;
    md.renderer.rules.html_inline = renderSafeHtml;
  }

  // GitHub math extensions: ```math fenced blocks and $`...`$ inline math.
  function _installMarkdownGithubMath(md) {
    if (md && md.inline && md.inline.ruler) {
      var ghMathInlineRule = function (state, silent) {
        if (!window.katex || typeof window.katex.renderToString !== 'function') return false;
        var s = state.src, p = state.pos, max = state.posMax;
        if (p + 4 >= max) return false;
        if (s.charCodeAt(p) !== 0x24 || s.charCodeAt(p + 1) !== 0x60) return false;
        var close = s.indexOf('`$', p + 2);
        if (close < 0 || close === p + 2 || close + 2 > max) return false;
        var expr = s.slice(p + 2, close);
        if (expr.indexOf('\n') >= 0 || expr.indexOf('`') >= 0) return false;
        if (!silent) {
          var tok = state.push('fp_gh_math_inline', 'math', 0);
          tok.content = expr;
        }
        state.pos = close + 2;
        return true;
      };
      if (typeof md.inline.ruler.after === 'function') {
        md.inline.ruler.after('escape', 'fp_gh_math_inline', ghMathInlineRule);
      } else if (typeof md.inline.ruler.before === 'function') {
        md.inline.ruler.before('backticks', 'fp_gh_math_inline', ghMathInlineRule);
      }
    }
    if (md && md.renderer) {
      md.renderer.rules = md.renderer.rules || {};
      var defaultFence = md.renderer.rules.fence || function (tokens, idx, options, env, slf) {
        return slf && typeof slf.renderToken === 'function' ? slf.renderToken(tokens, idx, options) : '';
      };
      md.renderer.rules.fence = function (tokens, idx, options, env, slf) {
        var token = tokens[idx];
        var info = token && token.info ? token.info.trim().toLowerCase().split(/\s+/)[0] : '';
        if (info === 'math' && window.katex && typeof window.katex.renderToString === 'function') {
          try {
            return '<div class="katex-display fp-md-math-block">'
              + window.katex.renderToString(token.content || '', { displayMode: true, throwOnError: false, strict: false, trust: false })
              + '</div>\n';
          } catch (_) { /* fall through to code block */ }
        }
        return defaultFence(tokens, idx, options, env, slf);
      };
      md.renderer.rules.fp_gh_math_inline = function (tokens, idx) {
        var expr = (tokens[idx] && tokens[idx].content) || '';
        if (window.katex && typeof window.katex.renderToString === 'function') {
          try {
            return window.katex.renderToString(expr, { displayMode: false, throwOnError: false, strict: false, trust: false });
          } catch (_) { /* fall through */ }
        }
        return '<code>' + _escapeHtml(expr) + '</code>';
      };
    }
  }

  // Accept image tags without enabling arbitrary HTML in Markdown documents.
  function _installMarkdownImages(md) {
    md.inline.ruler.before('html_inline', 'fp_image_tag', function (state, silent) {
      if (state.src.charAt(state.pos) !== '<') return false;
      var limit = typeof state.posMax === 'number' ? state.posMax : state.src.length;
      if (!/^<img(?=[ \t\r\n/>])/i.test(state.src.slice(state.pos, Math.min(limit, state.pos + 5)))) return false;
      var tagEnd = _scanHtmlTagEnd(state.src, state.pos + 4, limit);
      if (tagEnd < 0) return false;
      var image = _parseHtmlTagElement(state.src.slice(state.pos, tagEnd), 3);
      if (!image) return false;
      var rebuilt = _rebuildSafeImageTag(image);
      if (!rebuilt) return false;
      if (!silent) {
        var token = state.push('html_inline', '', 0);
        token.content = rebuilt;
        token.meta = _TRUSTED_HTML_META;
      }
      state.pos = tagEnd;
      return true;
    });
  }

  // Accept bare <br> / <br/> tags (commonly used inside GFM tables) without
  // enabling arbitrary HTML or allowing attributes.
  function _installMarkdownLineBreaks(md) {
    md.inline.ruler.before('html_inline', 'fp_br_tag', function (state, silent) {
      if (state.src.charAt(state.pos) !== '<') return false;
      var match = /^<br[ \t]*\/?>/i.exec(state.src.slice(state.pos, state.posMax));
      if (!match) return false;
      if (!silent) {
        state.push('hardbreak', 'br', 0);
      }
      state.pos += match[0].length;
      return true;
    });
  }

  function _scanTagEnd(src, pos, limit) {
    var quote = '';
    while (pos < limit) {
      var ch = src.charAt(pos);
      if (quote) {
        if (ch === quote) quote = '';
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') return pos + 1;
      }
      pos++;
    }
    return -1;
  }

  function _findSvgClose(src, startPos, maxPos, maxChars) {
    var limit = maxChars > 0 ? Math.min(maxPos, startPos + maxChars) : maxPos;
    if (!/^<svg(?=\s|>|\/)/i.test(src.slice(startPos, limit))) return -1;
    var firstEnd = _scanTagEnd(src, startPos + 4, limit);
    if (firstEnd < 0) return -1;
    if (src.slice(startPos, firstEnd).slice(-2) === '/>') return firstEnd;
    var depth = 1;
    var pos = firstEnd;
    while (pos < limit) {
      var lt = src.indexOf('<', pos);
      if (lt < 0 || lt >= limit) return -1;
      if (src.slice(lt, lt + 4) === '<!--') {
        var commentEnd = src.indexOf('-->', lt + 4);
        if (commentEnd < 0 || commentEnd + 3 > limit) return -1;
        pos = commentEnd + 3;
        continue;
      }
      if (src.slice(lt, lt + 9) === '<![CDATA[') {
        var cdataEnd = src.indexOf(']]>', lt + 9);
        if (cdataEnd < 0 || cdataEnd + 3 > limit) return -1;
        pos = cdataEnd + 3;
        continue;
      }
      if (/^<svg(?=\s|>|\/)/i.test(src.slice(lt, limit))) {
        var openEnd = _scanTagEnd(src, lt + 4, limit);
        if (openEnd < 0) return -1;
        if (src.slice(lt, openEnd).slice(-2) !== '/>') depth++;
        pos = openEnd;
        continue;
      }
      if (/^<\/svg\s*>/i.test(src.slice(lt, limit))) {
        var closeEnd = src.indexOf('>', lt + 5);
        if (closeEnd < 0 || closeEnd + 1 > limit) return -1;
        depth--;
        pos = closeEnd + 1;
        if (depth === 0) return pos;
        continue;
      }
      pos = lt + 1;
    }
    return -1;
  }

  function _buildMarkdownSvgEmbedHtml(rawSvg, parsed) {
    var codeHtml = _escapeHtml(rawSvg);
    if (window.hljs && typeof window.hljs.getLanguage === 'function'
        && window.hljs.getLanguage('xml') && _canHighlightMarkdownCode(rawSvg)) {
      try {
        codeHtml = window.hljs.highlight(rawSvg, { language: 'xml', ignoreIllegals: true }).value;
      } catch (_) {
        codeHtml = _escapeHtml(rawSvg);
      }
    }
    return '<div class="fp-svg-embed" data-fp-svg-embed="1">'
      + '<div class="fp-svg-embed-bar">'
      + '<span class="fp-svg-embed-label">SVG</span>'
      + '<span class="fp-svg-embed-meta">' + parsed.width + ' × ' + parsed.height + '</span>'
      + '<div class="fp-svg-embed-actions">'
      + '<button type="button" class="fp-svg-embed-btn" data-fp-svg-action="bg" aria-pressed="false" title="切换白色背景">白底</button>'
      + '<button type="button" class="fp-svg-embed-btn" data-fp-svg-action="source" aria-pressed="false" title="查看 SVG 源码">源码</button>'
      + '<button type="button" class="fp-svg-embed-btn" data-fp-svg-action="zoom" title="放大查看">放大</button>'
      + '</div></div>'
      + '<div class="fp-svg-embed-stage">'
      + '<img class="fp-svg-embed-img" src="' + _escapeHtml(_svgToDataUri(parsed.svgText)) + '" alt="SVG 图像" width="' + parsed.width + '" height="' + parsed.height + '">'
      + '</div>'
      + '<div class="fp-svg-embed-source" hidden><pre><code class="language-xml">' + codeHtml + '</code></pre></div>'
      + '</div>';
  }

  function _createMarkdownSvgEmbed(parsed) {
    var embed = document.createElement('div');
    embed.className = 'fp-svg-embed';
    embed.setAttribute('data-fp-svg-embed', '1');

    var bar = document.createElement('div');
    bar.className = 'fp-svg-embed-bar';
    var label = document.createElement('span');
    label.className = 'fp-svg-embed-label';
    label.textContent = 'SVG';
    var meta = document.createElement('span');
    meta.className = 'fp-svg-embed-meta';
    meta.textContent = parsed.width + ' × ' + parsed.height;
    var actions = document.createElement('div');
    actions.className = 'fp-svg-embed-actions';

    var mkActionBtn = function (action, text, title, toggleable) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'fp-svg-embed-btn';
      b.setAttribute('data-fp-svg-action', action);
      if (toggleable) b.setAttribute('aria-pressed', 'false');
      b.textContent = text;
      b.title = title;
      return b;
    };
    actions.append(
      mkActionBtn('bg', '白底', '切换白色背景', true),
      mkActionBtn('source', '源码', '查看 SVG 源码', true),
      mkActionBtn('zoom', '放大', '放大查看', false)
    );
    bar.append(label, meta, actions);

    var stage = document.createElement('div');
    stage.className = 'fp-svg-embed-stage';
    var img = document.createElement('img');
    img.className = 'fp-svg-embed-img';
    img.src = _svgToDataUri(parsed.svgText);
    img.alt = 'SVG 图像';
    img.setAttribute('width', String(parsed.width));
    img.setAttribute('height', String(parsed.height));
    stage.appendChild(img);

    var sourceBox = document.createElement('div');
    sourceBox.className = 'fp-svg-embed-source';
    sourceBox.hidden = true;

    embed.append(bar, stage, sourceBox);
    return { embed: embed, sourceBox: sourceBox };
  }

  function _installMarkdownSvg(md) {
    if (md && md.block && md.block.ruler && typeof md.block.ruler.before === 'function') {
      md.block.ruler.before('html_block', 'fp_svg_block', function (state, startLine, endLine, silent) {
        var pos = state.bMarks[startLine] + state.tShift[startLine];
        var max = state.eMarks[startLine];
        if (state.sCount[startLine] - state.blkIndent >= 4) return false;
        if (!/^<svg(?=\s|>|\/)/i.test(state.src.slice(pos, max))) return false;
        var maxPos = state.eMarks[endLine - 1];
        var closePos = _findSvgClose(state.src, pos, maxPos, 512 * 1024);
        if (closePos < 0) return false;
        var nextLine = startLine;
        while (nextLine + 1 < endLine && closePos > state.eMarks[nextLine]) {
          nextLine++;
        }
        if (/\S/.test(state.src.slice(closePos, state.eMarks[nextLine]))) return false;
        var rawSvg = state.src.slice(pos, closePos);
        var parsed = _sanitizeAndNormalizeSvg(rawSvg);
        if (!parsed.ok) return false;
        if (silent) return true;
        state.line = nextLine + 1;
        var token = state.push('html_block', '', 0);
        token.map = [startLine, state.line];
        token.content = _buildMarkdownSvgEmbedHtml(rawSvg, parsed);
        token.meta = _TRUSTED_HTML_META;
        return true;
      }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
    }

    if (md && md.inline && md.inline.ruler && typeof md.inline.ruler.before === 'function') {
      md.inline.ruler.before('html_inline', 'fp_svg_inline', function (state, silent) {
        if (state.src.charAt(state.pos) !== '<') return false;
        if (!/^<svg(?=\s|>|\/)/i.test(state.src.slice(state.pos, state.posMax))) return false;
        var closePos = _findSvgClose(state.src, state.pos, state.posMax, 64 * 1024);
        if (closePos < 0) return false;
        var rawSvg = state.src.slice(state.pos, closePos);
        var parsed = _sanitizeAndNormalizeSvg(rawSvg);
        if (!parsed.ok) return false;
        if (!silent) {
          var token = state.push('html_inline', '', 0);
          token.content = '<img class="fp-svg-inline" src="' + _escapeHtml(_svgToDataUri(parsed.svgText))
            + '" alt="SVG" width="' + parsed.width + '" height="' + parsed.height + '">';
          token.meta = _TRUSTED_HTML_META;
        }
        state.pos = closePos;
        return true;
      });
    }
  }

  function _openSvgLightbox(srcUrl, titleText, rawSvg) {
    if (typeof document === 'undefined' || !document.body) return;
    if (typeof document.__fpActiveSvgDialogClose === 'function') {
      document.__fpActiveSvgDialogClose();
    }
    var opener = document.activeElement;
    var overlay = document.createElement('div');
    overlay.className = 'fp-svg-dialog';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', titleText || 'SVG 图像查看器');

    var panel = document.createElement('div');
    panel.className = 'fp-svg-dialog-panel';
    var header = document.createElement('div');
    header.className = 'fp-svg-dialog-header';
    var title = document.createElement('strong');
    title.className = 'fp-svg-dialog-title';
    title.textContent = titleText || 'SVG 图像';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fp-svg-dialog-close';
    closeBtn.setAttribute('aria-label', '关闭图像查看器');
    closeBtn.textContent = '×';
    header.append(title, closeBtn);

    var dialogBody = document.createElement('div');
    dialogBody.className = 'fp-svg-dialog-body';
    panel.append(header, dialogBody);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    document.body.classList.add('fp-mermaid-dialog-open');

    var closed = false;
    function focusable() {
      return Array.prototype.filter.call(panel.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'), function (el) {
        return !el.disabled && el.tabIndex >= 0 && !el.closest('[hidden], [inert]')
          && window.getComputedStyle(el).display !== 'none' && window.getComputedStyle(el).visibility !== 'hidden';
      });
    }
    function closeDialog() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKeydown, true);
      _disposePreview(dialogBody);
      overlay.remove();
      if (document.body && !document.querySelector('.fp-mermaid-dialog, .fp-svg-dialog')) {
        document.body.classList.remove('fp-mermaid-dialog-open');
      }
      if (document.__fpActiveSvgDialogClose === closeDialog) {
        document.__fpActiveSvgDialogClose = null;
      }
      if (opener && opener.isConnected && !opener.disabled && typeof opener.focus === 'function') {
        opener.focus();
      }
    }
    function onKeydown(e) {
      if (window.CommandPalette && window.CommandPalette.isOpen && window.CommandPalette.isOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeDialog();
      } else if (e.key === 'Tab') {
        var items = focusable();
        if (!items.length) return;
        var first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
          e.preventDefault(); first.focus();
        }
      }
    }
    document.__fpActiveSvgDialogClose = closeDialog;
    document.addEventListener('keydown', onKeydown, true);
    closeBtn.addEventListener('click', closeDialog);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeDialog();
    });

    _renderImage(
      dialogBody,
      srcUrl,
      titleText || 'diagram.svg',
      typeof rawSvg === 'string' ? { svgText: rawSvg } : undefined
    );
    closeBtn.focus();
  }

  function _renderMarkdownSvgBlocks(root) {
    if (!root || !root.querySelectorAll) return;
    var blocks = root.querySelectorAll('pre > code.language-svg, pre > code.language-svg\\+xml');
    for (var i = 0; i < blocks.length; i++) {
      var codeEl = blocks[i];
      if (codeEl.closest && codeEl.closest('.fp-svg-embed')) continue;
      var pre = codeEl.parentElement;
      if (!pre || !pre.parentNode) continue;
      var rawSvg = codeEl.textContent || '';
      if (rawSvg.length > 512 * 1024) continue;
      var parsed = _sanitizeAndNormalizeSvg(rawSvg);
      if (!parsed.ok) {
        if (!pre.previousElementSibling || !pre.previousElementSibling.classList.contains('fp-svg-err')) {
          var errEl = document.createElement('div');
          errEl.className = 'fp-svg-err';
          errEl.textContent = 'SVG 渲染失败：' + parsed.error;
          pre.parentNode.insertBefore(errEl, pre);
        }
        continue;
      }
      var built = _createMarkdownSvgEmbed(parsed);
      pre.replaceWith(built.embed);
      built.sourceBox.appendChild(pre);
    }
  }

  function _bindMarkdownSvgInteractions(wrap) {
    if (!wrap) return function () {};
    function onClick(e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-fp-svg-action]') : null;
      if (btn && wrap.contains(btn)) {
        var embed = btn.closest('.fp-svg-embed');
        if (!embed) return;
        var action = btn.getAttribute('data-fp-svg-action');
        var stage = embed.querySelector('.fp-svg-embed-stage');
        var source = embed.querySelector('.fp-svg-embed-source');
        if (action === 'bg' && stage) {
          var nextLight = !stage.classList.contains('is-light-canvas');
          stage.classList.toggle('is-light-canvas', nextLight);
          btn.classList.toggle('is-active', nextLight);
          btn.setAttribute('aria-pressed', nextLight ? 'true' : 'false');
        } else if (action === 'source' && stage && source) {
          var showSource = source.hidden;
          source.hidden = !showSource;
          stage.hidden = showSource;
          btn.classList.toggle('is-active', showSource);
          btn.setAttribute('aria-pressed', showSource ? 'true' : 'false');
        } else if (action === 'zoom') {
          var imgEl = embed.querySelector('.fp-svg-embed-img');
          var codeEl = embed.querySelector('.fp-svg-embed-source pre code');
          if (imgEl) {
            _openSvgLightbox(
              imgEl.src,
              imgEl.getAttribute('alt') || 'diagram.svg',
              codeEl ? codeEl.textContent : undefined
            );
          }
        }
        return;
      }
      var img = e.target && e.target.closest ? e.target.closest('.fp-svg-embed-img') : null;
      if (img && wrap.contains(img)) {
        var parentEmbed = img.closest('.fp-svg-embed');
        var parentCode = parentEmbed && parentEmbed.querySelector('.fp-svg-embed-source pre code');
        _openSvgLightbox(
          img.src,
          img.getAttribute('alt') || 'diagram.svg',
          parentCode ? parentCode.textContent : undefined
        );
      }
    }
    wrap.addEventListener('click', onClick);
    return function () {
      wrap.removeEventListener('click', onClick);
    };
  }

  function _enhanceMarkdownSvgImg(rootEl, element, url) {
    if (typeof window.fetch !== 'function' || typeof window.DOMParser !== 'function') return;
    var mdWrap = (rootEl && rootEl.closest && rootEl.closest('.fp-md-wrap')) || rootEl;
    var hdrs = (window.Auth && Auth.headers) ? Auth.headers() : {};
    fetch(url, { headers: hdrs, cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (text) {
        if (!mdWrap || mdWrap.__fpMarkdownLive === false) return;
        var parsed = _sanitizeAndNormalizeSvg(text);
        if (!parsed.ok) return;
        if (!element.hasAttribute('width') && !element.hasAttribute('height')) {
          element.setAttribute('width', String(parsed.width));
          element.setAttribute('height', String(parsed.height));
        }
        if (parsed.neededNormalization) {
          var nextUrl = _svgToDataUri(parsed.svgText);
          if (window.URL && typeof window.URL.createObjectURL === 'function' && typeof window.Blob === 'function') {
            try {
              var blobUrl = window.URL.createObjectURL(new window.Blob([parsed.svgText], { type: 'image/svg+xml;charset=utf-8' }));
              mdWrap.__fpSvgBlobUrls = mdWrap.__fpSvgBlobUrls || [];
              mdWrap.__fpSvgBlobUrls.push(blobUrl);
              nextUrl = blobUrl;
            } catch (_) { /* keep data URI fallback */ }
          }
          element.setAttribute('src', nextUrl);
        }
      })
      .catch(function () { /* keep original raw img src */ });
  }

  // markdown-it plugin: Obsidian-flavored inline syntax.
  // We push our own html_inline tokens (rendered verbatim regardless of the
  // `html:false` option), so every bit of user text is escaped by hand first.
  function _obsidianMarkdown(md) {
    var esc = _escapeHtml;
    var IMG_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;

    // ==highlight==  ->  <mark>
    md.inline.ruler.before('emphasis', 'obs_mark', function (state, silent) {
      var s = state.src, p = state.pos;
      if (s.charCodeAt(p) !== 0x3D || s.charCodeAt(p + 1) !== 0x3D) return false;
      var hit = s.indexOf('==', p + 2);
      if (hit < 0) return false;
      var inner = s.slice(p + 2, hit);
      if (!inner || inner.indexOf('\n') >= 0) return false;
      if (!silent) {
        var t = state.push('html_inline', '', 0);
        t.content = '<mark class="fp-hl">' + esc(inner) + '</mark>';
        t.meta = _TRUSTED_HTML_META;
      }
      state.pos = hit + 2;
      return true;
    });

    // %%comment%%  ->  removed
    md.inline.ruler.before('emphasis', 'obs_comment', function (state, silent) {
      var s = state.src, p = state.pos;
      if (s.charCodeAt(p) !== 0x25 || s.charCodeAt(p + 1) !== 0x25) return false;
      var hit = s.indexOf('%%', p + 2);
      if (hit < 0) return false;
      state.pos = hit + 2; // swallow, emit nothing
      return true;
    });

    // Video embeds share the image token and are promoted after rendering.
    md.inline.ruler.before('image', 'obs_embed', function (state, silent) {
      var s = state.src, p = state.pos;
      if (s.charCodeAt(p) !== 0x21 || s.charCodeAt(p + 1) !== 0x5B || s.charCodeAt(p + 2) !== 0x5B) return false;
      var end = s.indexOf(']]', p + 3);
      if (end < 0) return false;
      var inner = s.slice(p + 3, end);
      if (!inner || inner.indexOf('\n') >= 0 || inner.indexOf('[[') >= 0) return false;
      if (!silent) {
        var parts = inner.split('|');
        var target = parts[0].split('#')[0].trim();
        var label = (parts[1] != null ? parts[1] : parts[0]).trim();
        var t = state.push('html_inline', '', 0);
        t.meta = _TRUSTED_HTML_META;
        if (IMG_RE.test(target) || VIDEO_RE.test(target)) {
          t.content = '<img class="fp-embed-img" src="' + esc(target) + '" alt="' + esc(label) + '">';
        } else {
          t.content = '<span class="fp-embed" title="嵌入文档: ' + esc(target) + '">'
            + '<svg class="fp-embed-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            + '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>'
            + esc(label) + '</span>';
        }
      }
      state.pos = end + 2;
      return true;
    });

    // [[#heading]] jumps in-document; [[file]] / [[file#heading]] resolve
    // relative to the current file and open through the shared link handler.
    md.inline.ruler.before('link', 'obs_wikilink', function (state, silent) {
      var s = state.src, p = state.pos;
      if (s.charCodeAt(p) !== 0x5B || s.charCodeAt(p + 1) !== 0x5B) return false;
      var end = s.indexOf(']]', p + 2);
      if (end < 0) return false;
      var inner = s.slice(p + 2, end);
      if (!inner || inner.indexOf('\n') >= 0 || inner.indexOf('[[') >= 0) return false;
      if (!silent) {
        var parts = inner.split('|');
        var target = parts[0].trim();
        var label = (parts[1] != null ? parts[1] : parts[0]).trim();
        var t = state.push('html_inline', '', 0);
        t.content = _wikilinkHtml(target, label, parts[1] != null);
        t.meta = _TRUSTED_HTML_META;
      }
      state.pos = end + 2;
      return true;
    });

    // #tag  ->  chip. Must follow start-of-line/whitespace/( and hold a non-digit.
    var TAG_RE = /^#[A-Za-z0-9_一-鿿][\w\/\-一-鿿]*/;
    md.inline.ruler.push('obs_tag', function (state, silent) {
      var s = state.src, p = state.pos;
      if (s.charCodeAt(p) !== 0x23) return false;
      if (p > 0) {
        var b = s.charCodeAt(p - 1);
        if (b !== 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x28) return false;
      }
      var m = TAG_RE.exec(s.slice(p));
      if (!m || /^#[0-9]+$/.test(m[0])) return false;
      if (!silent) {
        var t = state.push('html_inline', '', 0);
        t.content = '<span class="fp-tag">' + esc(m[0]) + '</span>';
        t.meta = _TRUSTED_HTML_META;
      }
      state.pos = p + m[0].length;
      return true;
    });
  }

  // Turn `> [!type] title` blockquotes into Obsidian callouts. Done on the
  // rendered DOM (not markdown-it) so the result is captured by the new-tab
  // export, which clones the live .fp-md-wrap.
  function _renderCallouts(wrap) {
    var NOTE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M8 7v4.2M8 4.8h.01"/></svg>';
    var LIST_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 4.2h10M3 8h7M3 11.8h10"/></svg>';
    var TIP_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 2.2a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .9 1.6h3.4c.1-.6.4-1.2.9-1.6A4.3 4.3 0 0 0 8 2.2ZM6.4 13.8h3.2"/></svg>';
    var WARN_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 2.2 14.3 13.3H1.7L8 2.2ZM8 6.2v3.6M8 11.5h.01"/></svg>';
    var IMPORTANT_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2.5 3.2A1.2 1.2 0 0 1 3.7 2h8.6a1.2 1.2 0 0 1 1.2 1.2v6.6a1.2 1.2 0 0 1-1.2 1.2H6.6L3.6 13.8V11a1.1 1.1 0 0 1-1.1-1.2V3.2ZM8 4.8v3.1M8 9.7h.01"/></svg>';
    var CAUTION_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5L5.5 2ZM8 5.2v3.6M8 11.1h.01"/></svg>';
    var CHECK_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="m5.2 8.2 1.9 1.9 3.8-4"/></svg>';
    var HELP_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M6.4 6.2a1.7 1.7 0 1 1 2.5 1.5c-.7.4-.9.8-.9 1.5v.4M8 11.6h.01"/></svg>';
    var ERR_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5L5.5 2ZM6 6l4 4M10 6l-4 4"/></svg>';
    var BUG_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="4.5" y="5" width="7" height="8" rx="3.5"/><path d="M6.2 5V3.4M9.8 5V3.4M2.5 7.5h2M11.5 7.5h2M2.5 11h2M11.5 11h2"/></svg>';
    var QUOTE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4.2 6.5h2.6v3.2H4.2V6.5Zm5 0h2.6v3.2H9.2V6.5Z"/></svg>';
    var ICONS = {
      note: NOTE_SVG, abstract: LIST_SVG, summary: LIST_SVG, tldr: LIST_SVG,
      info: NOTE_SVG, todo: CHECK_SVG, tip: TIP_SVG, hint: TIP_SVG,
      important: IMPORTANT_SVG, success: CHECK_SVG, check: CHECK_SVG, done: CHECK_SVG,
      question: HELP_SVG, help: HELP_SVG, faq: HELP_SVG, warning: WARN_SVG,
      caution: CAUTION_SVG, attention: WARN_SVG, failure: ERR_SVG, fail: ERR_SVG,
      missing: ERR_SVG, danger: ERR_SVG, error: ERR_SVG, bug: BUG_SVG,
      example: LIST_SVG, quote: QUOTE_SVG, cite: QUOTE_SVG,
    };
    var bqs = wrap.querySelectorAll('blockquote');
    Array.prototype.forEach.call(bqs, function (bq) {
      if (bq.classList.contains('fp-callout')) return;
      var first = bq.firstElementChild;
      if (!first || first.tagName !== 'P') return;
      var m = /^\s*\[!([\w-]+)\]([+-]?)\s*([^\n]*)/.exec(first.textContent);
      if (!m) return;
      var type = m[1].toLowerCase();
      var defTitle = type.charAt(0).toUpperCase() + type.slice(1);
      bq.classList.add('fp-callout', 'fp-callout-' + type);
      if (m[2]) bq.setAttribute('data-fp-callout-fold', m[2]);

      var html = first.innerHTML;
      var br = html.search(/<br\s*\/?>|\n/i);
      var titleHtml = (br >= 0 ? html.slice(0, br) : html).replace(/^\s*\[![\w-]+\][+-]?\s*/, '').trim();
      var restHtml = br >= 0 ? html.slice(br).replace(/^(?:<br\s*\/?>|\n)+/i, '') : '';

      var titleEl = document.createElement('div');
      titleEl.className = 'fp-callout-title';
      titleEl.innerHTML = '<span class="fp-callout-icon">' + (ICONS[type] || NOTE_SVG) + '</span>'
        + '<span class="fp-callout-titletext">' + (titleHtml || defTitle) + '</span>';

      if (restHtml.trim()) { first.innerHTML = restHtml; } else { first.remove(); }
      bq.insertBefore(titleEl, bq.firstChild);
    });
  }

  // Pull a leading YAML frontmatter block off the content. Returns the parsed
  // object (or null) and the body with the block removed. Deliberately a tiny
  // parser — covers `key: scalar`, `key: [a, b]`, and the multiline `- item`
  // list form that frontmatter actually uses; not a general YAML engine.
  function _extractFrontmatter(content) {
    var m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
    if (!m) return { fm: null, body: content, lineOffset: 0 };
    return {
      fm: _parseFrontmatter(m[1]),
      body: content.slice(m[0].length),
      lineOffset: (m[0].match(/\n/g) || []).length,
    };
  }

  function _stripQuotes(s) {
    s = s.trim();
    if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) {
      return s.slice(1, -1);
    }
    return s;
  }

  function _parseFrontmatter(text) {
    var obj = {}, lines = text.split(/\r?\n/), curKey = null;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      var li = /^\s*-\s+(.*)$/.exec(line);
      if (li && curKey) { (obj[curKey] = obj[curKey] || []).push(_stripQuotes(li[1])); continue; }
      var kv = /^([\w\-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      var k = kv[1], v = kv[2].trim();
      if (v === '') { obj[k] = []; curKey = k; }
      else if (/^\[.*\]$/.test(v)) {
        obj[k] = v.slice(1, -1).split(',').map(function (x) { return _stripQuotes(x); }).filter(Boolean);
        curKey = null;
      } else { obj[k] = _stripQuotes(v); curKey = null; }
    }
    return obj;
  }

  // Render frontmatter as an Obsidian-style properties card; `tags`/`tag`
  // values become the same chips as inline #tags.
  function _renderFrontmatter(fm) {
    var esc = _escapeHtml;
    // `anymux:` is panel metadata for the bar above an agent's draft, not a property.
    var rows = Object.keys(fm).filter(function (k) { return k !== 'anymux'; }).map(function (k) {
      var v = fm[k], valHtml;
      if (/^tags?$/i.test(k)) {
        var arr = Array.isArray(v) ? v : (v ? [v] : []);
        valHtml = arr.map(function (t) {
          var tag = String(t); if (tag.charAt(0) !== '#') tag = '#' + tag;
          return '<span class="fp-tag">' + esc(tag) + '</span>';
        }).join(' ');
      } else if (Array.isArray(v)) {
        valHtml = v.map(function (x) { return esc(String(x)); }).join(', ');
      } else { valHtml = esc(String(v)); }
      if (!valHtml) return '';
      return '<div class="fp-fm-row"><span class="fp-fm-key">' + esc(k)
        + '</span><span class="fp-fm-val">' + valHtml + '</span></div>';
    }).filter(Boolean).join('');
    return rows ? '<div class="fp-frontmatter">' + rows + '</div>' : '';
  }

  var _taskMarkerRe = /^([ \t]*(?:>[ \t]*)*(?:[-+*]|\d+[.)])[ \t]+)\[([ xX])\]/;

  function _installMarkdownTasks(md) {
    md.core.ruler.after('inline', 'fp_task_lists', function (state) {
      var lines = state.env.fpTaskLines;
      if (!lines) return;
      var lineOffset = state.env.fpTaskLineOffset || 0;
      state.tokens.forEach(function (token) {
        if (token.type !== 'list_item_open' || !token.map) return;
        var sourceLine = lines[token.map[0]];
        var match = typeof sourceLine === 'string' && _taskMarkerRe.exec(sourceLine);
        if (!match) return;
        token.attrJoin('class', 'fp-task-item');
        token.attrSet('data-fp-task-line', String(lineOffset + token.map[0]));
        token.attrSet('data-fp-task-expected', sourceLine);
      });
    });
  }

  function _replaceTaskMarkers(wrap) {
    Array.prototype.forEach.call(wrap.querySelectorAll('li.fp-task-item'), function (item) {
      var walker = document.createTreeWalker(item, 4);
      var textNode = null;
      var match = null;
      while ((textNode = walker.nextNode())) {
        match = /^\[([ xX])\][ \t]+/.exec(textNode.nodeValue);
        if (match) break;
      }
      if (!match || !textNode || !textNode.parentNode) {
        item.classList.remove('fp-task-item');
        item.removeAttribute('data-fp-task-line');
        item.removeAttribute('data-fp-task-expected');
        return;
      }
      var checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'fp-task-checkbox';
      checkbox.checked = match[1].toLowerCase() === 'x';
      checkbox.setAttribute('aria-label', '\u5207\u6362\u4efb\u52a1\u72b6\u6001');
      textNode.parentNode.insertBefore(checkbox, textNode);
      textNode.nodeValue = textNode.nodeValue.slice(match[0].length);
    });
  }

  function _bindMarkdownTaskToggles(wrap, filePath) {
    wrap.addEventListener('change', function (event) {
      var checkbox = event.target;
      if (!checkbox || !checkbox.classList || !checkbox.classList.contains('fp-task-checkbox')) return;
      var item = checkbox.closest('li.fp-task-item');
      var current = _currentFile;
      var line = item && Number(item.getAttribute('data-fp-task-line'));
      var expectedLine = item && item.getAttribute('data-fp-task-expected');
      if (
        !current || current.absPath !== filePath || !Number.isInteger(line) || line < 0
        || !expectedLine || current.mtimeMs == null || current.size == null
      ) {
        checkbox.checked = !checkbox.checked;
        _notifyFailure('\u65e0\u6cd5\u540c\u6b65\u4efb\u52a1\u72b6\u6001');
        return;
      }

      var checked = checkbox.checked;
      checkbox.disabled = true;
      item.classList.add('fp-task-saving');
      var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
      headers['Content-Type'] = 'application/json';
      fetch(_machine() + '/api/files/markdown-task', {
        method: 'PATCH', headers: headers, cache: 'no-store',
        body: JSON.stringify({
          path: current.absPath,
          line: line,
          checked: checked,
          expectedLine: expectedLine,
          expectedMtimeMs: current.mtimeMs,
          expectedSize: current.size,
        }),
      })
        .then(function (response) {
          return response.json().then(function (result) {
            return { status: response.status, result: result };
          });
        })
        .then(function (response) {
          if (response.status === 401) { close(); return false; }
          if (!response.result.success) {
            var error = new Error(response.result.error || '\u4fdd\u5b58\u4efb\u52a1\u72b6\u6001\u5931\u8d25');
            error.status = response.status;
            throw error;
          }
          return _refreshCurrent(true);
        })
        .then(function () {
          if (checkbox.isConnected) {
            checkbox.disabled = false;
            item.classList.remove('fp-task-saving');
          }
        })
        .catch(function (err) {
          if (checkbox.isConnected) {
            checkbox.checked = !checked;
            checkbox.disabled = false;
            item.classList.remove('fp-task-saving');
          }
          if (err && err.status === 409) {
            _refreshCurrent(true);
            _notifyFailure('\u6587\u4ef6\u5df2\u88ab\u5916\u90e8\u4fee\u6539\uff0c\u9884\u89c8\u5df2\u5237\u65b0');
            return;
          }
          _notifyFailure('\u4fdd\u5b58\u4efb\u52a1\u72b6\u6001\u5931\u8d25\uff1a' + (err && err.message ? err.message : err));
        });
    });
  }

  function _prepareMarkdownMedia(wrap, filePath) {
    var tokenQs = typeof Auth !== 'undefined' ? Auth.wsTokenParam() : '';
    wrap.querySelectorAll('source[srcset]').forEach(function (source) {
      var candidates = _parseSrcsetCandidates(source.getAttribute('srcset') || '');
      if (!candidates) { source.remove(); return; }
      var rewritten = [];
      for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        if (/^data:/i.test(c.url)) continue;
        var st = _resolveMarkdownHref(filePath, c.url);
        if (st.kind !== 'file' && st.kind !== 'web') continue;
        var sUrl = st.kind === 'web' ? st.href
          : _machine() + '/api/files/raw?path=' + encodeURIComponent(st.path) + (tokenQs ? '&' + tokenQs : '');
        rewritten.push(c.descriptor ? (sUrl + ' ' + c.descriptor) : sUrl);
      }
      if (!rewritten.length) source.remove();
      else source.setAttribute('srcset', rewritten.join(', '));
    });
    _syncMarkdownColorScheme(wrap);
    wrap.querySelectorAll('img[src], a[href]').forEach(function (element) {
      var isLink = element.tagName === 'A';
      var src = element.getAttribute(isLink ? 'href' : 'src');
      var isVideo = VIDEO_RE.test(src);
      if (isLink && !isVideo) return;
      if (!isLink && /^data:/i.test(src)) return;
      var ghModeMatch = !isLink ? /#(gh-(dark|light)-mode-only)$/i.exec(src) : null;
      if (ghModeMatch) {
        element.setAttribute('data-fp-color-scheme-only', ghModeMatch[2].toLowerCase());
      }
      var target = _resolveMarkdownHref(filePath, src);
      if (target.kind !== 'file' && target.kind !== 'web') {
        if (!isLink) element.replaceWith(document.createTextNode(element.alt || '媒体地址无效'));
        return;
      }
      var url = target.kind === 'web' ? target.href
        : _machine() + '/api/files/raw?path=' + encodeURIComponent(target.path) + (tokenQs ? '&' + tokenQs : '');
      // Preserve media fragments such as #t=5,10 on local video URLs.
      var hashAt = src.indexOf('#');
      if (target.kind === 'file' && hashAt >= 0 && !ghModeMatch) url += src.slice(hashAt);
      if (!isVideo) {
        element.setAttribute('src', url);
        if (target.kind === 'file' && /\.svg(?:[?#]|$)/i.test(target.path)) {
          element.classList.add('fp-md-svg-img');
          element.setAttribute('data-fp-svg-src', url);
          _enhanceMarkdownSvgImg(wrap, element, url);
        }
        return;
      }
      var video = _createVideo(url, isLink ? element.textContent : element.alt);
      if (isLink) element.after(video);
      else element.replaceWith(video);
    });
  }

  function _renderMarkdownFragment(md, fragmentText, fragmentLines, lineOffset, sharedReferences) {
    var reconciler = window.AnymuxMarkdownReconciler;
    var env = {
      fpTaskLines: fragmentLines,
      fpTaskLineOffset: lineOffset || 0,
    };
    if (reconciler && typeof reconciler.preprocessCjkBold === 'function') {
      fragmentText = reconciler.preprocessCjkBold(fragmentText);
      env.anymuxCjkPreprocessed = true;
    }
    if (sharedReferences) env.references = Object.assign({}, sharedReferences);
    var tokens = md.parse(fragmentText, env);
    if (Array.isArray(tokens)) {
      tokens.forEach(function (token) {
        if (token.level === 0 && Array.isArray(token.map) && /_open$/.test(token.type)) {
          token.attrSet('data-fp-source-line', String(token.map[0] + 1 + (lineOffset || 0)));
        }
      });
    }
    return md.renderer.render(tokens, md.options, env);
  }

  function _applyMarkdownHeadingIds(root, headingSpecs, usedIds) {
    if (!root) return;
    var headings = Array.prototype.slice.call(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    var specs = Array.isArray(headingSpecs) ? headingSpecs : [];
    var specIdx = 0;
    usedIds = usedIds || {};
    headings.forEach(function (heading) {
      var text = heading.textContent || '';
      var norm = _normalizeMarkdownHeading(text);
      var base = _markdownHeadingSlug(text);
      var id = '';
      for (var k = specIdx; k < specs.length; k++) {
        if (specs[k].normalized === norm || specs[k].slug === base) {
          id = specs[k].id;
          specIdx = k + 1;
          break;
        }
      }
      if (!id) {
        id = base;
        var n = 0;
        while (usedIds[id]) {
          n++;
          id = base + '-' + n;
        }
      }
      usedIds[id] = true;
      heading.id = id;
      heading.setAttribute('tabindex', '-1');
    });
  }

  function _postProcessMarkdownRoot(root, filePath, readOnly, headingSpecs, usedIds) {
    _renderMarkdownSvgBlocks(root);
    _prepareMarkdownMedia(root, filePath);
    _replaceTaskMarkers(root);
    if (readOnly) {
      root.querySelectorAll('.fp-task-checkbox').forEach(function (checkbox) { checkbox.disabled = true; });
    }
    _renderCallouts(root);
    if (headingSpecs || usedIds) {
      _applyMarkdownHeadingIds(root, headingSpecs, usedIds);
    }
    if (window.AnymuxMarkdown && typeof window.AnymuxMarkdown.enhanceFragment === 'function') {
      window.AnymuxMarkdown.enhanceFragment(root, { filePath: filePath, readOnly: readOnly });
    }
  }

  function _hasMarkdownReviewRail() {
    return !!(window.AnymuxMarkdown && typeof window.AnymuxMarkdown.mountShellEnhancements === 'function'
      && window.AnymuxMarkdownReview && typeof window.AnymuxMarkdownReview.mount === 'function');
  }

  function _bindMarkdownReviewNotes(wrap, filePath, paneId) {
    if (!wrap || !window.ReviewNotes || _hasMarkdownReviewRail()) return function () {};
    var mdScopeKey = 'md:' + String(filePath || '');
    var activeBlock = null;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fp-md-note-btn';
    btn.textContent = '+ 批注';

    function detachBtn() {
      if (btn.parentNode) btn.remove();
      activeBlock = null;
    }

    function attachBtn(block) {
      if (!block || !wrap.contains(block)) return;
      if (activeBlock === block && btn.parentNode === block) return;
      activeBlock = block;
      block.classList.add('fp-md-block-row');
      var lineNo = Math.max(1, Number(block.getAttribute('data-fp-source-line') || 1));
      btn.setAttribute('aria-label', '针对第 ' + lineNo + ' 行段落添加批注');
      block.appendChild(btn);
    }

    function findBlock(target) {
      if (!target || !target.closest) return null;
      var block = target.closest('[data-fp-source-line]');
      return block && wrap.contains(block) ? block : null;
    }

    function onPointerEnter(ev) {
      var block = findBlock(ev.target);
      if (block) attachBtn(block);
    }

    function onPointerLeave() {
      if (document.activeElement !== btn) detachBtn();
    }

    function onFocusOut(ev) {
      if (!ev.relatedTarget || !wrap.contains(ev.relatedTarget)) detachBtn();
    }

    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var block = activeBlock || findBlock(btn.parentElement);
      if (!block) return;
      var lineNo = Math.max(1, Number(block.getAttribute('data-fp-source-line') || 1));
      var old = wrap.querySelector('.fp-md-note-editor');
      if (old) old.remove();
      var editor = document.createElement('form');
      editor.className = 'fp-md-note-editor';
      editor.setAttribute('data-fp-hold-refresh', '1');
      var ta = document.createElement('textarea');
      ta.rows = 2;
      ta.placeholder = '输入对第 ' + lineNo + ' 行段落的批注…';
      var actions = document.createElement('div');
      actions.className = 'fp-md-note-actions';
      var injectBtn = document.createElement('button');
      injectBtn.type = 'submit';
      injectBtn.className = 'fp-panzoom-btn';
      injectBtn.textContent = '添加并注入终端 (不回车)';
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'fp-panzoom-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', function () {
        editor.remove();
        _syncAutoRefresh();
      });
      actions.append(cancelBtn, injectBtn);
      editor.append(ta, actions);
      editor.addEventListener('submit', function (subEv) {
        subEv.preventDefault();
        var text = ta.value.trim();
        if (!text) return;
        var snippet = String(block.textContent || '').replace(/\+\s*批注/, '').trim();
        var note = window.ReviewNotes.addNote({
          scopeKey: mdScopeKey,
          path: filePath,
          startLine: lineNo,
          endLine: lineNo,
          excerpt: snippet,
          comment: text,
        });
        if (note) {
          window.ReviewNotes.injectToTerminal([note], { paneId: paneId }).catch(function () {});
        }
        editor.remove();
        _syncAutoRefresh();
      });
      block.after(editor);
      ta.focus();
    });

    wrap.addEventListener('mouseover', onPointerEnter);
    wrap.addEventListener('focusin', onPointerEnter);
    wrap.addEventListener('mouseleave', onPointerLeave);
    wrap.addEventListener('focusout', onFocusOut);

    return function () {
      wrap.removeEventListener('mouseover', onPointerEnter);
      wrap.removeEventListener('focusin', onPointerEnter);
      wrap.removeEventListener('mouseleave', onPointerLeave);
      wrap.removeEventListener('focusout', onFocusOut);
      detachBtn();
    };
  }

  function _markdownScrollRoot(wrap) {
    if (!wrap) return null;
    if (window.getComputedStyle) {
      var ov = window.getComputedStyle(wrap).overflowY;
      if (ov === 'auto' || ov === 'scroll') return wrap;
      var parent = wrap.parentElement;
      if (parent) {
        var pov = window.getComputedStyle(parent).overflowY;
        if (pov === 'auto' || pov === 'scroll') return parent;
      }
    }
    return wrap;
  }

  function _createMarkdownMermaidRunner(wrap) {
    var queue = [];
    var pendingHosts = [];
    var queuedSet = typeof WeakSet === 'function' ? new WeakSet() : null;
    var running = false;
    var activated = false;
    var diagramSeq = 0;
    var observer = null;
    var readyPromise = null;

    function markSeen(host) {
      if (queuedSet) queuedSet.add(host);
    }

    function hasSeen(host) {
      return queuedSet ? queuedSet.has(host) : false;
    }

    function ensureReady() {
      if (readyPromise) return readyPromise;
      readyPromise = _loadScript(CDN.mermaid).then(function () {
        if (!wrap.__fpMarkdownLive) return false;
        // Pin a system font so mermaid measures text with the SAME
        // always-available font it renders with. Waiting on document.fonts.ready
        // guards against late-loading webfont reflow causing overlapping boxes.
        _initializeMermaidTheme();
        var fontsReady = (document.fonts && document.fonts.ready)
          ? document.fonts.ready : Promise.resolve();
        return fontsReady.then(function () {
          return !!wrap.__fpMarkdownLive;
        });
      });
      return readyPromise;
    }

    function pump() {
      if (running || !wrap.__fpMarkdownLive || queue.length === 0) return;
      running = true;
      ensureReady()
        .then(function (live) {
          if (!live || !wrap.__fpMarkdownLive || queue.length === 0) {
            running = false;
            return;
          }
          var block = queue.shift();
          if (!block || !block.parentElement || !wrap.contains(block)) {
            running = false;
            pump();
            return;
          }
          var code = block.textContent;
          var idx = diagramSeq++;
          var container = document.createElement('div');
          container.className = 'mermaid';
          container.__fpMermaidSource = code;
          container.setAttribute('data-fp-export-name', 'mermaid-diagram-' + (idx + 1) + '.png');
          block.parentElement.replaceWith(container);
          _initializeMermaidTheme();
          var id = 'fp-mmd-' + Date.now() + '-' + idx;
          return window.mermaid.render(id, code)
            .then(function (res) {
              if (!wrap.__fpMarkdownLive) return;
              container.innerHTML = res.svg;
              _prepareMermaid(container);
              _installMermaidInteractions(container);
            })
            .catch(function (err) {
              if (!wrap.__fpMarkdownLive) return;
              var box = document.createElement('div');
              var msg = document.createElement('div');
              msg.className = 'fp-mermaid-err';
              msg.textContent = 'Mermaid 渲染失败：' + (err && err.message ? err.message : err);
              var p = document.createElement('pre');
              var c = document.createElement('code');
              c.textContent = code;
              p.appendChild(c);
              box.appendChild(msg);
              box.appendChild(p);
              container.replaceWith(box);
            })
            .finally(function () {
              running = false;
              if (wrap.__fpMarkdownLive) pump();
            });
        })
        .catch(function () {
          running = false;
        });
    }

    function enqueue(block) {
      if (!block || !wrap.__fpMarkdownLive) return;
      queue.push(block);
      pump();
    }

    function observeRoot(root) {
      if (!root || !wrap.__fpMarkdownLive) return;
      var blocks = root.querySelectorAll('code.language-mermaid');
      var hasObserver = typeof window.IntersectionObserver === 'function';
      for (var i = 0; i < blocks.length; i++) {
        var block = blocks[i];
        var host = block.parentElement || block;
        if (hasSeen(host)) continue;
        if (hasObserver && observer) {
          markSeen(host);
          observer.observe(host);
        } else if (!hasObserver && activated) {
          markSeen(host);
          enqueue(block);
        } else {
          pendingHosts.push({ host: host, block: block });
        }
      }
    }

    function activate() {
      if (!wrap.__fpMarkdownLive) return;
      activated = true;
      if (typeof window.IntersectionObserver === 'function') {
        if (!observer) {
          observer = new window.IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
              if (!entry.isIntersecting || !wrap.__fpMarkdownLive) return;
              observer.unobserve(entry.target);
              var targetBlock = entry.target.matches && entry.target.matches('code.language-mermaid')
                ? entry.target
                : entry.target.querySelector('code.language-mermaid');
              if (targetBlock) enqueue(targetBlock);
            });
          }, { root: _markdownScrollRoot(wrap), rootMargin: '400px 0px' });
        }
        var queued = pendingHosts.splice(0);
        for (var i = 0; i < queued.length; i++) {
          var item = queued[i];
          if (hasSeen(item.host)) continue;
          markSeen(item.host);
          observer.observe(item.host);
        }
        return;
      }
      var fallback = pendingHosts.splice(0);
      for (var j = 0; j < fallback.length; j++) {
        var fb = fallback[j];
        if (hasSeen(fb.host)) continue;
        markSeen(fb.host);
        enqueue(fb.block);
      }
    }

    function dispose() {
      activated = false;
      queue.length = 0;
      pendingHosts.length = 0;
      running = false;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }

    return {
      observeRoot: observeRoot,
      activate: activate,
      dispose: dispose,
    };
  }

  function _attachMarkdownOutline(wrap, items, options) {
    options = options || {};
    if (!wrap || !items || !items.length) return null;
    wrap.classList.add('fp-has-outline');

    var shell = document.createElement('div');
    shell.className = 'fp-md-shell fp-has-outline';

    var bar = document.createElement('div');
    bar.className = 'fp-md-outline';

    var popoverId = 'fp-md-outline-pop-' + (++_mdOutlineSeq);
    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'fp-md-outline-toggle';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.setAttribute('aria-haspopup', 'true');
    toggleBtn.setAttribute('aria-controls', popoverId);
    toggleBtn.setAttribute('aria-label', '文档目录');
    toggleBtn.title = '打开文档目录';

    var icon = document.createElement('span');
    icon.className = 'fp-md-outline-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">'
      + '<line x1="2.5" y1="4" x2="13.5" y2="4"/>'
      + '<line x1="5" y1="8" x2="13.5" y2="8"/>'
      + '<line x1="5" y1="12" x2="11.5" y2="12"/>'
      + '</svg>';

    var currentEl = document.createElement('span');
    currentEl.className = 'fp-md-outline-current';
    currentEl.textContent = items[0] ? items[0].title : '目录';

    var countEl = document.createElement('span');
    countEl.className = 'fp-md-outline-count';
    countEl.textContent = '1 / ' + items.length;

    var caret = document.createElement('span');
    caret.className = 'fp-md-outline-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M4 6l4 4 4-4"/>'
      + '</svg>';

    toggleBtn.append(icon, currentEl, countEl, caret);

    var actions = document.createElement('div');
    actions.className = 'fp-md-outline-actions';

    var topBtn = document.createElement('button');
    topBtn.type = 'button';
    topBtn.className = 'fp-md-outline-top';
    topBtn.setAttribute('aria-label', '回到顶部');
    topBtn.title = '回到顶部';
    topBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M8 12.5V3.5"/><path d="M4.5 7L8 3.5L11.5 7"/>'
      + '</svg><span class="fp-md-outline-top-label">顶部</span>';
    topBtn.hidden = true;
    actions.appendChild(topBtn);

    var expandBtn = null;
    if (typeof options.onExpandAll === 'function') {
      expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'fp-md-outline-expand';
      expandBtn.textContent = '展开全部';
      expandBtn.hidden = !options.hasPending;
      expandBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        expandBtn.disabled = true;
        options.onExpandAll();
      });
      actions.appendChild(expandBtn);
    }

    var progressBar = document.createElement('div');
    progressBar.className = 'fp-md-outline-progress';
    progressBar.setAttribute('aria-hidden', 'true');
    var progressFill = document.createElement('span');
    progressFill.className = 'fp-md-outline-progress-fill';
    progressBar.appendChild(progressFill);

    bar.append(toggleBtn, actions, progressBar);

    var popover = document.createElement('div');
    popover.className = 'fp-md-outline-popover';
    popover.id = popoverId;
    popover.hidden = true;

    var popoverHead = document.createElement('div');
    popoverHead.className = 'fp-md-outline-popover-head';
    var popoverRow = document.createElement('div');
    popoverRow.className = 'fp-md-outline-popover-row';
    var popoverTitle = document.createElement('span');
    popoverTitle.className = 'fp-md-outline-popover-title';
    popoverTitle.textContent = '文档目录';
    var popoverMeta = document.createElement('span');
    popoverMeta.className = 'fp-md-outline-popover-meta';
    var lineSuffix = options.lineCount != null ? (' · ' + options.lineCount + ' 行') : '';
    popoverMeta.textContent = options.sectionCount != null
      ? (options.sectionCount + ' 节' + lineSuffix)
      : (items.length + ' 个标题' + lineSuffix);
    popoverRow.append(popoverTitle, popoverMeta);
    var popoverCtx = document.createElement('div');
    popoverCtx.className = 'fp-md-outline-popover-ctx';
    popoverCtx.hidden = true;
    popoverHead.append(popoverRow, popoverCtx);

    var nav = document.createElement('nav');
    nav.className = 'fp-md-outline-list';
    nav.setAttribute('aria-label', '文档目录');

    var linkNodes = [];
    var activeIdx = 0;
    var isOpen = false;
    var hostedModal = null;

    function updatePopoverMetaContext() {
      var parts = [];
      var modal = wrap.closest ? wrap.closest('.fp-modal') : null;
      var adSource = modal ? modal.querySelector(':scope > .ad-bar:not([hidden]) .ad-source') : null;
      if (adSource && adSource.textContent) parts.push(adSource.textContent.trim());
      if (options.filePath) {
        var dir = String(options.filePath).replace(/\/[^/]+\/?$/, '') || '/';
        parts.push(dir);
      }
      if (parts.length) {
        var ctxText = parts.join(' · ');
        popoverCtx.textContent = ctxText;
        popoverCtx.title = options.filePath ? (parts.length > 1 ? (parts[0] + ' · ' + options.filePath) : options.filePath) : ctxText;
        popoverCtx.hidden = false;
      } else {
        popoverCtx.textContent = '';
        popoverCtx.removeAttribute('title');
        popoverCtx.hidden = true;
      }
    }

    function updateBarLabels(idx) {
      var resolvedIdx = idx >= 0 && items[idx] ? idx : 0;
      if (items[resolvedIdx]) {
        currentEl.textContent = items[resolvedIdx].title;
        countEl.textContent = (resolvedIdx + 1) + ' / ' + items.length;
      }
    }

    function setActive(idx) {
      var nextIdx = idx >= 0 && idx < linkNodes.length ? idx : 0;
      if (nextIdx !== activeIdx || (linkNodes[nextIdx] && !linkNodes[nextIdx].classList.contains('is-active'))) {
        if (activeIdx >= 0 && linkNodes[activeIdx]) {
          linkNodes[activeIdx].classList.remove('is-active');
          linkNodes[activeIdx].removeAttribute('aria-current');
        }
        activeIdx = nextIdx;
        if (linkNodes[activeIdx]) {
          linkNodes[activeIdx].classList.add('is-active');
          linkNodes[activeIdx].setAttribute('aria-current', 'location');
        }
      }
      updateBarLabels(activeIdx);
    }

    function setOpen(next) {
      var openState = !!next;
      if (openState === isOpen) return;
      isOpen = openState;
      if (isOpen) {
        updatePopoverMetaContext();
        if (shell.classList.contains('fp-outline-hosted')) {
          shell.style.removeProperty('--fp-outline-bar-h');
          if (toggleBtn.getBoundingClientRect && shell.getBoundingClientRect) {
            var toggleRect = toggleBtn.getBoundingClientRect();
            var shellRect = shell.getBoundingClientRect();
            if (toggleRect.width > 0 && shellRect.width > 0) {
              var desiredLeft = Math.round(toggleRect.left - shellRect.left);
              var maxPopW = Math.min(460, Math.max(0, shellRect.width - 24));
              var maxLeft = Math.max(12, Math.round(shellRect.width - maxPopW - 12));
              var clampedLeft = Math.max(12, Math.min(desiredLeft, maxLeft));
              popover.style.left = clampedLeft + 'px';
            } else {
              popover.style.left = '';
            }
          }
        } else {
          if (bar.offsetHeight > 0) {
            shell.style.setProperty('--fp-outline-bar-h', bar.offsetHeight + 'px');
          }
          popover.style.left = '';
        }
        popover.hidden = false;
        bar.classList.add('is-open');
        popover.classList.add('is-open');
        toggleBtn.setAttribute('aria-expanded', 'true');
        syncActive();
        if (activeIdx >= 0 && linkNodes[activeIdx] && nav.clientHeight > 0) {
          var targetLink = linkNodes[activeIdx];
          nav.scrollTop = Math.max(0, targetLink.offsetTop - nav.clientHeight / 2);
        }
      } else {
        popover.hidden = true;
        bar.classList.remove('is-open');
        popover.classList.remove('is-open');
        toggleBtn.setAttribute('aria-expanded', 'false');
      }
    }

    items.forEach(function (item, idx) {
      var a = document.createElement('a');
      a.className = 'fp-md-outline-link';
      if (item.level === 1) a.classList.add('is-top');
      else if (item.level >= 3) a.classList.add('is-sub');
      a.textContent = item.title;
      if (item.id) {
        a.href = '#' + encodeURIComponent(item.id);
      } else {
        a.href = '#fp-md-sec-' + (item.sectionIndex != null ? item.sectionIndex : idx);
      }
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        setOpen(false);
        setActive(idx);
        if (item.id) {
          _scrollMarkdownHeading(wrap, item.id);
        } else if (typeof options.onJumpSection === 'function') {
          options.onJumpSection(item.sectionIndex);
        }
      });
      linkNodes.push(a);
      nav.appendChild(a);
    });

    if (linkNodes[0]) {
      linkNodes[0].classList.add('is-active');
      linkNodes[0].setAttribute('aria-current', 'location');
    }

    popover.append(popoverHead, nav);
    if (wrap.parentNode) wrap.parentNode.insertBefore(shell, wrap);
    shell.append(bar, popover, wrap);

    var scrollTarget = wrap;
    var scrollFrame = null;
    var scrollBound = false;

    function elementTop(el) {
      if (!el) return 0;
      if (scrollTarget.clientHeight > 0 && el.getBoundingClientRect && scrollTarget.getBoundingClientRect) {
        return el.getBoundingClientRect().top - scrollTarget.getBoundingClientRect().top + scrollTarget.scrollTop;
      }
      return el.offsetTop || 0;
    }

    function updateProgress(scrollTop) {
      var maxScroll = scrollTarget ? Math.max(0, (scrollTarget.scrollHeight || 0) - (scrollTarget.clientHeight || 0)) : 0;
      var ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
      progressFill.style.transform = 'scaleX(' + ratio.toFixed(4) + ')';
      progressBar.classList.toggle('is-visible', ratio > 0.002);
    }

    function syncActive() {
      var scrollTop = scrollTarget ? (scrollTarget.scrollTop || 0) : 0;
      topBtn.hidden = scrollTop <= 180;
      updateProgress(scrollTop);
      var anchorY = scrollTop + 44;
      var best = -1;
      for (var i = 0; i < items.length; i++) {
        var el = typeof items[i].getElement === 'function' ? items[i].getElement() : null;
        if (!el) continue;
        if (elementTop(el) <= anchorY) best = i;
        else if (best >= 0) break;
      }
      if (best < 0 && items.length > 0) best = 0;
      setActive(best);
    }

    toggleBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      setOpen(!isOpen);
    });

    popover.addEventListener('keydown', function (ev) {
      if (!linkNodes.length) return;
      var currentFocus = document.activeElement;
      var pos = linkNodes.indexOf(currentFocus);
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        var nextPos = pos >= 0 ? Math.min(linkNodes.length - 1, pos + 1) : 0;
        linkNodes[nextPos].focus();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        var prevPos = pos > 0 ? pos - 1 : 0;
        linkNodes[prevPos].focus();
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        linkNodes[0].focus();
      } else if (ev.key === 'End') {
        ev.preventDefault();
        linkNodes[linkNodes.length - 1].focus();
      }
    });

    topBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      setOpen(false);
      if (scrollTarget && typeof scrollTarget.scrollTo === 'function') {
        scrollTarget.scrollTo({ top: 0, behavior: 'smooth' });
      } else if (scrollTarget) {
        scrollTarget.scrollTop = 0;
      }
      if (scrollTarget && scrollTarget !== wrap) wrap.scrollTop = 0;
      syncActive();
    });

    function onDocMousedown(ev) {
      if (isOpen && !bar.contains(ev.target) && !popover.contains(ev.target)) {
        setOpen(false);
      }
    }

    function onDocKeydown(ev) {
      if (ev.key === 'Escape' && isOpen) {
        ev.preventDefault();
        ev.stopPropagation();
        setOpen(false);
        toggleBtn.focus();
      }
    }

    function onScroll() {
      if (scrollFrame != null || !wrap.__fpMarkdownLive) return;
      var schedule = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
      scrollFrame = schedule(function () {
        scrollFrame = null;
        if (wrap.__fpMarkdownLive) syncActive();
      });
    }

    document.addEventListener('mousedown', onDocMousedown);
    document.addEventListener('keydown', onDocKeydown, true);

    function mountBarHost() {
      var modal = wrap.closest ? wrap.closest('.fp-modal') : null;
      var header = modal && !_isMobileReader() ? modal.querySelector(':scope > .fp-header') : null;
      if (header) {
        header.querySelectorAll(':scope > .fp-md-outline').forEach(function (stale) {
          if (stale !== bar) stale.remove();
        });
        var actionsEl = header.querySelector(':scope > .fp-actions');
        if (bar.parentNode !== header) {
          if (actionsEl) header.insertBefore(bar, actionsEl);
          else header.appendChild(bar);
        }
        if (progressBar.parentNode !== shell) {
          shell.insertBefore(progressBar, shell.firstChild);
        }
        bar.classList.add('fp-md-outline-in-header');
        shell.classList.add('fp-outline-hosted');
        modal.classList.add('fp-has-header-outline');
        hostedModal = modal;
      } else {
        if (bar.parentNode !== shell) {
          shell.insertBefore(bar, shell.firstChild);
        }
        if (progressBar.parentNode !== bar) {
          bar.appendChild(progressBar);
        }
        bar.classList.remove('fp-md-outline-in-header');
        shell.classList.remove('fp-outline-hosted');
        if (hostedModal) {
          hostedModal.classList.remove('fp-has-header-outline');
          hostedModal = null;
        }
      }
    }

    function activate() {
      if (!wrap.__fpMarkdownLive) return;
      mountBarHost();
      if (scrollBound) {
        syncActive();
        return;
      }
      scrollTarget = _markdownScrollRoot(wrap) || wrap;
      scrollTarget.addEventListener('scroll', onScroll, { passive: true });
      scrollBound = true;
      syncActive();
    }

    function dispose() {
      document.removeEventListener('mousedown', onDocMousedown);
      document.removeEventListener('keydown', onDocKeydown, true);
      if (scrollBound && scrollTarget) {
        scrollTarget.removeEventListener('scroll', onScroll);
        scrollBound = false;
      }
      if (scrollFrame != null) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(scrollFrame);
        clearTimeout(scrollFrame);
        scrollFrame = null;
      }
      if (bar.parentNode && bar.parentNode !== shell) bar.remove();
      if (hostedModal) {
        hostedModal.classList.remove('fp-has-header-outline');
        hostedModal = null;
      }
    }

    return {
      shell: shell,
      element: bar,
      popover: popover,
      activate: activate,
      syncActive: syncActive,
      setOpen: setOpen,
      setHasPending: function (hasPending) {
        if (expandBtn) expandBtn.hidden = !hasPending;
      },
      dispose: function () {
        if (wrap.__fpSyncOutlineActive === syncActive) wrap.__fpSyncOutlineActive = null;
        dispose();
      },
    };
  }

  function _hasMarkdownMath(content) {
    var text = String(content || '');
    if (text.indexOf('$') < 0 && text.indexOf('\\(') < 0 && text.indexOf('\\[') < 0 && !/(?:```|~~~)\s*math(?:\s|$)/i.test(text)) {
      return false;
    }
    // Strip fenced code blocks and inline code spans so shell variables ($PATH,
    // $ anymux, $A/$B) inside code do not trigger KaTeX CDN loading.
    var lines = text.split(/\r?\n/);
    var out = [];
    var fenceChar = '';
    var fenceLen = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceChar) {
        if (m && m[1].charAt(0) === fenceChar && m[1].length >= fenceLen && line.slice(m[0].length).trim() === '') {
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }
      if (m) {
        fenceChar = m[1].charAt(0);
        fenceLen = m[1].length;
        if (/^math(?:\s|$)/i.test(line.slice(m[0].length).trim())) return true;
        continue;
      }
      out.push(line);
    }
    var joined = out.join('\n');
    if (joined.indexOf('$`') >= 0) {
      var withoutMultiCode = joined.replace(/(`{2,})[\s\S]*?\1/g, '');
      if (/(^|[^\\`])\$`[^`\n]+`\$/m.test(withoutMultiCode)) return true;
    }
    var stripped = joined.replace(/`+[^`\n]*`+/g, '');
    if (stripped.indexOf('$') < 0 && stripped.indexOf('\\(') < 0 && stripped.indexOf('\\[') < 0) {
      return false;
    }
    if (/(^|[^\\])\$\$(?!\s*\$\$)[\s\S]+?\$\$/.test(stripped)) return true;
    if (/(^|[^\\$])\$(?!\s)[^$\n]*?[^\s$\\]\$(?![A-Za-z0-9])/.test(stripped)) return true;
    if (/(^|[^\\])\\\[[\s\S]+?\\\]/.test(stripped)) return true;
    if (/(^|[^\\])\\\([^\n]+?\\\)/.test(stripped)) return true;
    return false;
  }

  function _renderMarkdown(body, content, filePath, paneId, readOnly, isCurrent, fileObj, hostBody) {
    isCurrent = isCurrent || function () { return true; };
    body.innerHTML = '<div class="fp-loading" role="status">正在排版文档\u2026</div>';
    var hasMath = _hasMarkdownMath(content);
    var mdVendor = window.AnymuxMarkdown && window.AnymuxMarkdown.VENDOR;
    var markdownItVendor = (mdVendor && mdVendor.markdownIt) || '/vendor/markdown/markdown-it.min.js';
    var hljsVendor = (mdVendor && mdVendor.hljs) || '/vendor/markdown/highlight.min.js';

    // Load highlight.js theme CSS without blocking local vendored markdown-it + hljs.
    _loadCSS(CDN.hljsCss).catch(function () { /* optional */ });

    return Promise.all([
      _loadScriptWithFallback(markdownItVendor, CDN.markdownIt),
      _loadScriptWithFallback(hljsVendor, CDN.hljs).catch(function () { /* hljs optional */ }),
    ])
      .then(function () {
        if (!isCurrent()) return null;
        var md = window.markdownit({
          html: true,
          linkify: true,
          highlight: function (str, lang) {
            // Fences in a language highlight.js lacks or oversized blocks stay plain.
            if (window.hljs && lang && window.hljs.getLanguage(lang) && _canHighlightMarkdownCode(str)) {
              try {
                return window.hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
              } catch (_) { /* fallback */ }
            }
            return '';
          },
        });

        md.use(_installMarkdownGithubHtml);
        md.use(_installMarkdownImages);
        md.use(_installMarkdownLineBreaks);
        md.use(_installMarkdownSvg);
        md.use(_obsidianMarkdown);
        _installMarkdownTasks(md);
        if (window.AnymuxMarkdown && typeof window.AnymuxMarkdown.installMarkdownExtensions === 'function') {
          window.AnymuxMarkdown.installMarkdownExtensions(md);
        }

        var katexLoaded;
        if (!hasMath) {
          katexLoaded = Promise.resolve();
        } else {
          _loadCSS(CDN.katexCss).catch(function () { /* KaTeX CSS optional */ });
          if (window.markdownitKatex) {
            md.use(window.markdownitKatex);
            katexLoaded = Promise.resolve();
          } else {
            katexLoaded = new Promise(function (resolve) {
              var settled = false;
              var timer = null;
              var finishKatex = function () {
                if (settled) return;
                settled = true;
                if (timer != null) {
                  window.clearTimeout(timer);
                  timer = null;
                }
                resolve();
              };
              timer = window.setTimeout(finishKatex, KATEX_LOAD_TIMEOUT_MS);
              _loadScript(CDN.katexJs, KATEX_LOAD_TIMEOUT_MS)
                .then(function () { return _loadScript(CDN.markdownItKatex, KATEX_LOAD_TIMEOUT_MS); })
                .then(function () {
                  if (!settled && window.markdownitKatex) md.use(window.markdownitKatex);
                  finishKatex();
                })
                .catch(finishKatex);
            });
          }
        }

        return katexLoaded.then(function () {
          md.use(_installMarkdownGithubMath);
          return md;
        });
      })
      .then(function (md) {
        if (!md || !isCurrent()) return false;
        var fmExtract = _extractFrontmatter(content);
        if (window.AnymuxMarkdownReconciler && typeof window.AnymuxMarkdownReconciler.normalizeStreamingMarkdown === 'function') {
          fmExtract.body = window.AnymuxMarkdownReconciler.normalizeStreamingMarkdown(fmExtract.body);
        }
        var fmHtml = fmExtract.fm ? _renderFrontmatter(fmExtract.fm) : '';
        var bodyLines = fmExtract.body.split(/\r?\n/);
        var isProgressive = fmExtract.body.length > MD_PROGRESSIVE_CHARS || bodyLines.length > MD_PROGRESSIVE_LINES;
        var split = isProgressive ? _splitMarkdownSections(fmExtract.body, fmExtract.lineOffset) : null;

        body.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.className = 'fp-md-wrap';
        wrap.__fpMarkdownLive = true;

        var mermaidRunner = _createMarkdownMermaidRunner(wrap);
        var svgDispose = _bindMarkdownSvgInteractions(wrap);
        var notesDispose = function () {};
        var sectionObserver = null;
        var scrollTimer = null;
        var expandFrame = null;
        var onFallbackScroll = null;

        if (!split || split.sections.length <= 1) {
          wrap.innerHTML = fmHtml + _renderMarkdownFragment(md, fmExtract.body, bodyLines, fmExtract.lineOffset);
          body.appendChild(wrap);
          _postProcessMarkdownRoot(wrap, filePath, readOnly);
          _prepareMarkdownNavigation(wrap, filePath, paneId);
          if (!readOnly) _bindMarkdownTaskToggles(wrap, filePath);
          if (window.ReviewNotes && !readOnly && !_hasMarkdownReviewRail()) notesDispose = _bindMarkdownReviewNotes(wrap, filePath, paneId);
          mermaidRunner.observeRoot(wrap);
          var singleHeadings = Array.prototype.slice.call(wrap.querySelectorAll('h1[id], h2[id], h3[id]'));
          var singleOutlineItems = singleHeadings.map(function (h) {
            return {
              title: String(h.textContent || '').trim(),
              level: Number(h.tagName.slice(1)) || 2,
              id: h.id,
              getElement: function () { return h; },
            };
          });
          var singleOutlineCtrl = singleHeadings.length >= 4 ? _attachMarkdownOutline(wrap, singleOutlineItems, { lineCount: bodyLines.length, filePath: filePath }) : null;
          if (singleOutlineCtrl) wrap.__fpSyncOutlineActive = singleOutlineCtrl.syncActive;
          var singleShell = singleOutlineCtrl ? singleOutlineCtrl.shell : null;
          if (!singleShell) {
            singleShell = document.createElement('div');
            singleShell.className = 'fp-md-shell';
            if (wrap.parentNode) wrap.parentNode.insertBefore(singleShell, wrap);
            else body.appendChild(singleShell);
            singleShell.appendChild(wrap);
          }
          var resolveMdFile = function () {
            return (_currentFile && _currentFile.absPath === filePath) ? _currentFile : (fileObj || _currentFile);
          };
          var singleShellDispose = (window.AnymuxMarkdown && typeof window.AnymuxMarkdown.mountShellEnhancements === 'function')
            ? window.AnymuxMarkdown.mountShellEnhancements({
              shell: singleShell,
              wrap: wrap,
              body: hostBody || body,
              outlineCtrl: singleOutlineCtrl,
              outlineItems: singleOutlineItems,
              filePath: filePath,
              paneId: paneId,
              readOnly: readOnly,
              rawContent: content,
              file: fileObj || _currentFile,
              getFile: resolveMdFile,
              refresh: function () { return _refreshCurrent(true); },
            })
            : function () {};
          wrap.__fpActivateMarkdown = function () {
            if (!wrap.__fpMarkdownLive || !wrap.isConnected) return;
            if (singleOutlineCtrl) singleOutlineCtrl.activate();
            mermaidRunner.activate();
          };
          wrap.__fpMarkdownDispose = function () {
            _clearMarkdownJumpState(wrap);
            singleShellDispose();
            if (singleOutlineCtrl) singleOutlineCtrl.dispose();
            if (typeof document !== 'undefined' && typeof document.__fpActiveSvgDialogClose === 'function') {
              document.__fpActiveSvgDialogClose();
            }
            svgDispose();
            mermaidRunner.dispose();
            notesDispose();
          };
          if (wrap.isConnected) wrap.__fpActivateMarkdown();
          return true;
        }

        var sections = split.sections;
        var usedHeadingIds = {};
        var sectionNodes = [];
        var renderedFlags = new Array(sections.length);
        var outlineCtrl = null;
        var activated = false;

        if (fmHtml) {
          var fmBox = document.createElement('div');
          fmBox.innerHTML = fmHtml;
          while (fmBox.firstChild) wrap.appendChild(fmBox.firstChild);
        }

        var totalSubHeadings = sections.reduce(function (sum, sec) {
          return sum + sec.headings.filter(function (h) { return h.level <= 3; }).length;
        }, 0);
        var includeLevel3 = totalSubHeadings <= 80;
        var outlineItems = [];
        sections.forEach(function (sec, idx) {
          var list = sec.headings.filter(function (h) { return h.level <= (includeLevel3 ? 3 : 2); });
          if (list.length > 0) {
            list.forEach(function (h) {
              outlineItems.push({
                title: h.text,
                level: h.level,
                id: h.id,
                sectionIndex: idx,
                getElement: function () {
                  var secEl = sectionNodes[idx];
                  if (!renderedFlags[idx]) return secEl;
                  var escId = String(h.id || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                  return (secEl && secEl.querySelector('[id="' + escId + '"]')) || secEl;
                },
              });
            });
          } else {
            outlineItems.push({
              title: sec.title || ('第 ' + (idx + 1) + ' 节'),
              level: sec.titleLevel || 2,
              id: sec.titleId || '',
              sectionIndex: idx,
              getElement: function () { return sectionNodes[idx]; },
            });
          }
        });

        function expandAllSections() {
          var cursor = 0;
          function step() {
            expandFrame = null;
            if (!wrap.__fpMarkdownLive) return;
            var mounted = 0;
            while (cursor < sections.length && mounted < 2) {
              if (!renderedFlags[cursor]) {
                mountSection(cursor);
                mounted++;
              }
              cursor++;
            }
            if (cursor < sections.length) {
              var schedule = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
              expandFrame = schedule(step);
            }
          }
          step();
        }

        function updateExpandVisibility() {
          if (!outlineCtrl) return;
          var hasPending = false;
          for (var k = 0; k < renderedFlags.length; k++) {
            if (!renderedFlags[k]) { hasPending = true; break; }
          }
          outlineCtrl.setHasPending(hasPending);
        }

        function renderSectionHtml(sec) {
          return _renderMarkdownFragment(md, sec.text, sec.lines, sec.lineOffset, split.references);
        }

        function mountSection(idx) {
          if (idx < 0 || idx >= sections.length || renderedFlags[idx]) return;
          renderedFlags[idx] = true;
          var sec = sections[idx];
          var secEl = sectionNodes[idx];
          if (sectionObserver) sectionObserver.unobserve(secEl);
          secEl.classList.remove('is-pending');
          secEl.style.minHeight = '';
          secEl.innerHTML = renderSectionHtml(sec);
          _postProcessMarkdownRoot(secEl, filePath, readOnly, sec.headings, usedHeadingIds);
          mermaidRunner.observeRoot(secEl);
          updateExpandVisibility();
          if (typeof wrap.__fpOnSectionMounted === 'function') wrap.__fpOnSectionMounted(idx);
        }

        var initialChars = 0;
        for (var i = 0; i < sections.length; i++) {
          (function (idx, sec) {
            var secEl = document.createElement('section');
            secEl.className = 'fp-md-section';
            secEl.setAttribute('data-fp-section-index', String(idx));
            secEl.__fpRenderSectionInto = function (targetEl) {
              targetEl.innerHTML = renderSectionHtml(sec);
              _postProcessMarkdownRoot(targetEl, filePath, readOnly, sec.headings, {});
            };
            sectionNodes.push(secEl);
            wrap.appendChild(secEl);

            var mountNow = idx === 0 || (idx < MD_INITIAL_SECTIONS && initialChars < MD_INITIAL_CHARS);
            initialChars += sec.charCount;
            if (mountNow) {
              mountSection(idx);
            } else {
              renderedFlags[idx] = false;
              secEl.classList.add('is-pending');
              secEl.style.minHeight = Math.max(120, Math.min(2400, sec.lineCount * 22)) + 'px';
              var placeholder = document.createElement('div');
              placeholder.className = 'fp-md-section-placeholder';
              var titleSpan = document.createElement('span');
              titleSpan.className = 'fp-md-section-title';
              titleSpan.textContent = sec.title || ('第 ' + (idx + 1) + ' 节');
              var loadBtn = document.createElement('button');
              loadBtn.type = 'button';
              loadBtn.className = 'fp-md-section-load';
              loadBtn.textContent = '加载此节（约 ' + sec.lineCount + ' 行）';
              loadBtn.addEventListener('click', function () {
                mountSection(idx);
              });
              placeholder.append(titleSpan, loadBtn);
              secEl.appendChild(placeholder);
            }
          })(i, sections[i]);
        }

        outlineCtrl = _attachMarkdownOutline(wrap, outlineItems, {
          sectionCount: sections.length,
          lineCount: bodyLines.length,
          filePath: filePath,
          hasPending: renderedFlags.some(function (flag) { return !flag; }),
          onExpandAll: expandAllSections,
          onJumpSection: function (idx) {
            mountSection(idx);
            if (sectionNodes[idx]) _scrollMarkdownTarget(wrap, sectionNodes[idx]);
          },
        });
        if (outlineCtrl) wrap.__fpSyncOutlineActive = outlineCtrl.syncActive;

        wrap.__fpEnsureHeadingRendered = function (headingRef) {
          var targetNorm = _normalizeMarkdownHeading(headingRef);
          var targetSlug = _markdownHeadingSlug(headingRef);
          for (var k = 0; k < sections.length; k++) {
            var hs = sections[k].headings;
            for (var h = 0; h < hs.length; h++) {
              if (hs[h].id === headingRef || hs[h].id === targetSlug) {
                if (!renderedFlags[k]) mountSection(k);
                return;
              }
            }
          }
          for (var k2 = 0; k2 < sections.length; k2++) {
            var hs2 = sections[k2].headings;
            for (var h2 = 0; h2 < hs2.length; h2++) {
              if (hs2[h2].normalized === targetNorm || hs2[h2].slug === targetSlug) {
                if (!renderedFlags[k2]) mountSection(k2);
                return;
              }
            }
          }
          if (targetNorm) {
            for (var m = 0; m < sections.length; m++) {
              if (!renderedFlags[m] && sections[m].text.toLowerCase().indexOf(targetNorm) >= 0) {
                mountSection(m);
              }
            }
          }
        };

        wrap.__fpEnsureLineRendered = function (rawLine) {
          var lineNo = Number(rawLine);
          if (!Number.isFinite(lineNo) || lineNo < 1) return;
          var chosen = -1;
          for (var k = 0; k < sections.length; k++) {
            var startLine = (sections[k].lineOffset || 0) + 1;
            var endLine = startLine + Math.max(1, sections[k].lineCount || 0) - 1;
            if (lineNo >= startLine && lineNo <= endLine) {
              chosen = k;
              break;
            }
            if (startLine <= lineNo) chosen = k;
          }
          if (chosen >= 0 && !renderedFlags[chosen]) mountSection(chosen);
        };

        wrap.__fpHydrateAroundScroll = function (targetTop) {
          var topPos = Math.max(0, Number(targetTop) || 0);
          var viewH = wrap.clientHeight || 800;
          var minY = Math.max(0, topPos - 600);
          var maxY = topPos + viewH + 600;
          var cursorY = 0;
          for (var k = 0; k < sectionNodes.length; k++) {
            var node = sectionNodes[k];
            var h = node.offsetHeight || parseFloat(node.style.minHeight) || 240;
            var top = node.offsetTop || cursorY;
            cursorY = top + h;
            if (!renderedFlags[k] && top + h >= minY && top <= maxY) {
              mountSection(k);
            }
          }
        };

        body.appendChild(outlineCtrl ? outlineCtrl.shell : wrap);
        var progShell = outlineCtrl ? outlineCtrl.shell : null;
        if (!progShell) {
          progShell = document.createElement('div');
          progShell.className = 'fp-md-shell';
          if (wrap.parentNode) wrap.parentNode.insertBefore(progShell, wrap);
          else body.appendChild(progShell);
          progShell.appendChild(wrap);
        }
        _prepareMarkdownNavigation(wrap, filePath, paneId, { skipHeadingIds: true });
        if (!readOnly) _bindMarkdownTaskToggles(wrap, filePath);
        if (window.ReviewNotes && !readOnly && !_hasMarkdownReviewRail()) notesDispose = _bindMarkdownReviewNotes(wrap, filePath, paneId);
        var resolveProgMdFile = function () {
          return (_currentFile && _currentFile.absPath === filePath) ? _currentFile : (fileObj || _currentFile);
        };
        var progShellDispose = (window.AnymuxMarkdown && typeof window.AnymuxMarkdown.mountShellEnhancements === 'function')
          ? window.AnymuxMarkdown.mountShellEnhancements({
            shell: progShell,
            wrap: wrap,
            body: hostBody || body,
            outlineCtrl: outlineCtrl,
            outlineItems: outlineItems,
            filePath: filePath,
            paneId: paneId,
            readOnly: readOnly,
            rawContent: content,
            mountSection: mountSection,
            file: fileObj || _currentFile,
            getFile: resolveProgMdFile,
            refresh: function () { return _refreshCurrent(true); },
          })
          : function () {};

        wrap.__fpActivateMarkdown = function () {
          if (!wrap.__fpMarkdownLive || !wrap.isConnected) return;
          if (!activated) {
            activated = true;
            if (typeof window.IntersectionObserver === 'function') {
              sectionObserver = new window.IntersectionObserver(function (entries) {
                entries.forEach(function (entry) {
                  if (!entry.isIntersecting || !wrap.__fpMarkdownLive) return;
                  var secIdx = Number(entry.target.getAttribute('data-fp-section-index'));
                  if (Number.isInteger(secIdx)) mountSection(secIdx);
                });
              }, { root: _markdownScrollRoot(wrap), rootMargin: '600px 0px' });
              for (var k = 0; k < sectionNodes.length; k++) {
                if (!renderedFlags[k]) sectionObserver.observe(sectionNodes[k]);
              }
            } else {
              onFallbackScroll = function () {
                if (scrollTimer != null || !wrap.__fpMarkdownLive) return;
                var schedule = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
                scrollTimer = schedule(function () {
                  scrollTimer = null;
                  if (wrap.__fpMarkdownLive) wrap.__fpHydrateAroundScroll(wrap.scrollTop);
                });
              };
              wrap.addEventListener('scroll', onFallbackScroll, { passive: true });
            }
          }
          if (outlineCtrl) outlineCtrl.activate();
          mermaidRunner.activate();
        };

        wrap.__fpMarkdownDispose = function () {
          _clearMarkdownJumpState(wrap);
          progShellDispose();
          if (outlineCtrl) outlineCtrl.dispose();
          if (sectionObserver) {
            sectionObserver.disconnect();
            sectionObserver = null;
          }
          if (onFallbackScroll) {
            wrap.removeEventListener('scroll', onFallbackScroll);
            onFallbackScroll = null;
          }
          if (scrollTimer != null) {
            if (window.cancelAnimationFrame) window.cancelAnimationFrame(scrollTimer);
            clearTimeout(scrollTimer);
            scrollTimer = null;
          }
          if (expandFrame != null) {
            if (window.cancelAnimationFrame) window.cancelAnimationFrame(expandFrame);
            clearTimeout(expandFrame);
            expandFrame = null;
          }
          if (typeof document !== 'undefined' && typeof document.__fpActiveSvgDialogClose === 'function') {
            document.__fpActiveSvgDialogClose();
          }
          svgDispose();
          mermaidRunner.dispose();
          notesDispose();
        };

        if (wrap.isConnected) wrap.__fpActivateMarkdown();
        return true;
      })
      .catch(function () {
        if (isCurrent()) _renderCode(body, content, 'markdown');
        else return false;
      });
  }

  // --- Path / URL detection (delegated to the DOM-free LinkDetect core) ---

  // Runs on a single LOGICAL line (wrapped rows already merged); returns
  // matches { text, kind, href, lineRef, startCol, endCol }. All regex logic
  // lives in the terminal plugin's link-detect.js (window.LinkDetect) so it is unit-tested.
  //   kind 'web'       -> open href in a new browser tab
  //   kind 'file'      -> open in the file preview (lineRef jumps to a line)
  //   kind 'ambiguous' -> let the user choose web vs file (e.g. example.com)
  function _findLinks(line) {
    if (typeof LinkDetect === 'undefined') return [];
    return LinkDetect.findLinks(line).map(function (m) {
      return { text: m.text, kind: m.kind, href: m.href, lineRef: m.lineRef,
        fragment: m.fragment || null, startCol: m.start, endCol: m.end };
    });
  }

  // --- Wrapped line helpers ---

  // --- Segments: the panes and boxes in a row ---
  //
  // tmux draws a split window as one screen, so a row holds every pane beside
  // each other with a border between them, and a TUI draws boxes with text
  // inside. A row is read per segment, the cells between two vertical lines
  // (or the row's edges), and text only goes on in the segment of the next row
  // that has the same edges. A row without such lines is one segment, read as
  // it always was. Segments are { lo, hi }: cell columns, hi excluded.

  // A stroke through the cell from top to bottom, or from its middle down or
  // up: box sides, and tmux's pane borders also where they meet other borders.
  var DIVIDER_RE = /[│┃┆┇┊┋├-╋╎╏║╞-╬]/g;
  // Horizontal strokes: rules, and tmux's borders between panes above each other.
  var RULE_RE = /[─━┄┅┈┉╌╍═]/;

  function _wholeSeg(line) {
    return { lo: 0, hi: line.length };
  }

  function _segmentsOf(line) {
    var text = line.translateToString(false);
    DIVIDER_RE.lastIndex = 0;
    var m = DIVIDER_RE.exec(text);
    if (!m) return [_wholeSeg(line)];
    var segs = [];
    var lo = 0;
    var col = 0;
    var at = 0;
    for (; m; m = DIVIDER_RE.exec(text)) {
      col = _advanceCol(line, col, m.index - at);
      at = m.index;
      if (col > lo) segs.push({ lo: lo, hi: col });
      lo = col + 1;
    }
    if (line.length > lo) segs.push({ lo: lo, hi: line.length });
    return segs;
  }

  // The segment of `line` with the edges of `seg`, or null.
  function _segmentLike(line, seg) {
    if (!line || !seg) return null;
    var segs = _segmentsOf(line);
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].lo === seg.lo && segs[i].hi === seg.hi) return segs[i];
    }
    return null;
  }

  function _segmentAt(line, col) {
    var segs = _segmentsOf(line);
    for (var i = 0; i < segs.length; i++) {
      if (col >= segs[i].lo && col < segs[i].hi) return segs[i];
    }
    return null;
  }

  // Where the terminal wraps, text runs from a row's last column into the next
  // row's first: out of the last segment and into the first.
  function _lastSegment(line) {
    var segs = line ? _segmentsOf(line) : [];
    var last = segs[segs.length - 1];
    return last && last.hi === line.length ? last : null;
  }

  function _firstSegment(line) {
    var first = line ? _segmentsOf(line)[0] : null;
    return first && first.lo === 0 ? first : null;
  }

  // What a caller that names no segment means: the row's first.
  function _defaultSeg(line) {
    return _segmentsOf(line)[0];
  }

  function _segText(line, seg, trim) {
    var s = seg.lo === 0 && seg.hi >= line.length
      ? line.translateToString(trim)
      : line.translateToString(false, seg.lo, seg.hi);
    return trim ? s.replace(/\s+$/, '') : s;
  }

  // The segment's last cell holds a glyph: its text reached the right edge.
  function _segFull(line, seg) {
    var s = _segText(line, seg, false);
    return s.length > 0 && !/\s$/.test(s);
  }

  // Collect a logical line by merging wrapped buffer lines.
  // Returns { text, startRow, rows } where rows is an array of
  // { line, row, strStart, strLen } for each physical row.
  // A physical row is "full" (reached the right margin) if its last printable
  // cell is non-blank — a strong signal the next line is a forced continuation.

  // Return the number of leading characters to omit from `below` when two
  // physical rows form one logical line, or -1 when they must stay separate.
  //
  // TUIs such as Codex may render their own wrapping as real newlines instead
  // of letting tmux/xterm mark the continuation with `isWrapped`. Their
  // continuation is commonly a hanging indent aligned with the path's start:
  //
  //   Documents/.../DataAnt-Android14-
  //   property_service-Wuying....md
  //
  // Accept that shape only when its trailing link begins at exactly the same
  // indentation and the ordinary seam heuristic
  // accepts the path characters after the indent. A TUI may wrap to its own
  // narrower content width, so hanging-indent joins deliberately do not require
  // the xterm row itself to be full. This keeps unrelated indented prose on a
  // new logical line while supporting Codex/Claude-style rendered paragraphs.
  function _hardJoinStrip(above, below, seg) {
    if (!above || !below || typeof LinkDetect === 'undefined') return -1;
    seg = seg || _wholeSeg(above);
    var prevText = _segText(above, seg, true);
    var nextText = _segText(below, seg, true);
    if (_segFull(above, seg) && LinkDetect.shouldJoinHardWrap(prevText, true, nextText)) return 0;

    var indentMatch = /^( +)/.exec(nextText);
    if (!indentMatch) return -1;
    var stripChars = indentMatch[1].length;
    var continuation = nextText.slice(stripChars);
    if (!continuation || !LinkDetect.shouldJoinHardWrap(prevText, true, continuation)) return -1;

    var tailLinks = LinkDetect.findLinks(prevText);
    for (var i = tailLinks.length - 1; i >= 0; i--) {
      if (tailLinks[i].start === stripChars && tailLinks[i].end === prevText.length) {
        // Validate the seam as a whole, not just as two individually plausible
        // tokens. The joined result must be one file link covering both rows.
        var joined = prevText + continuation;
        var joinedLinks = LinkDetect.findLinks(joined);
        for (var j = joinedLinks.length - 1; j >= 0; j--) {
          if (joinedLinks[j].kind === 'file' && joinedLinks[j].start === stripChars &&
              joinedLinks[j].end === joined.length) return stripChars;
        }
      }
    }
    return -1;
  }

  function _hardJoins(above, below, seg) {
    return _hardJoinStrip(above, below, seg) >= 0;
  }

  // The rows of one logical line by the strict rules: soft wraps, and at most
  // one hard newline that the rules above are sure about. Each row is read in
  // segment `seg` (the row's first when none is given), and a hard newline
  // only joins it to the segment of the next row with the same edges.
  function _strictRows(buffer, bufRow, seg) {
    var line = buffer.getLine(bufRow);
    if (!line) return { startRow: bufRow, objs: [] };
    // Walk backward to the true start: up the soft-wrap chain always, and
    // across ONE hard-newline join (Fix 10) so that the continuation row
    // resolves to the SAME merged line as the joined row (else its standalone
    // fragment would match as a wrong link / be unclickable).
    var startRow = bufRow;
    var startSeg = seg || _defaultSeg(line);
    var crossedHard = false;
    for (;;) {
      while (startRow > 0 && startSeg.lo === 0) {
        var prev = buffer.getLine(startRow);
        if (!prev || !prev.isWrapped) break;
        var before = _lastSegment(buffer.getLine(startRow - 1));
        if (!before) break;
        startRow--;
        startSeg = before;
      }
      if (crossedHard || startRow === 0) break;
      var above = buffer.getLine(startRow - 1);
      var cur = buffer.getLine(startRow);
      if (cur && !cur.isWrapped && _segmentLike(above, startSeg) && _hardJoins(above, cur, startSeg)) {
        startRow--;            // cross the hard newline upward
        crossedHard = true;
        continue;              // climb the predecessor's soft-wrap chain
      }
      break;
    }
    // Collect forward: soft-wrapped continuations always; a single hard-newline
    // row only when the conservative heuristic says the token was split.
    var first = buffer.getLine(startRow);
    if (!first) return { startRow: startRow, objs: [] };
    var lineObjs = [{ line: first, row: startRow, seg: startSeg, stripChars: 0, trimEnd: -1 }];
    var row = startRow + 1;
    var joinedHard = false;
    while (row < buffer.length) {
      var ln = buffer.getLine(row);
      if (!ln) break;
      var last = lineObjs[lineObjs.length - 1];
      if (ln.isWrapped) {
        var next = last.seg.hi === last.line.length ? _firstSegment(ln) : null;
        if (!next) break;
        lineObjs.push({ line: ln, row: row, seg: next, stripChars: 0, trimEnd: -1 });
        row++;
        continue;
      }
      if (joinedHard || !_segmentLike(ln, last.seg)) break;   // at most one hard-newline join per logical line
      var stripChars = _hardJoinStrip(last.line, ln, last.seg);
      if (stripChars < 0) break;
      lineObjs.push({ line: ln, row: row, seg: last.seg, stripChars: stripChars, trimEnd: -1 });
      joinedHard = true;
      row++;                   // keep collecting the joined row's soft-wrap chain
    }
    return { startRow: startRow, objs: lineObjs };
  }

  // Build the merged string from rows { line, row, seg, stripChars, trimEnd }:
  // only the segment's cells are read, and of those `stripChars` leading
  // characters (a continuation's indent or frame) and everything from string
  // index `trimEnd` on (a box's right edge) stay out of the text. Non-final
  // wrapped rows keep a trailing pad space when a wide CJK glyph could not
  // split across the margin; trim it so the URL/path is not severed at the
  // wrap point (D30).
  function _buildLogical(lineObjs, startRow) {
    var text = '';
    var rows = [];
    for (var i = 0; i < lineObjs.length; i++) {
      var l = lineObjs[i].line;
      var seg = lineObjs[i].seg || _wholeSeg(l);
      var strip = lineObjs[i].stripChars || 0;
      var full = _segText(l, seg, i < lineObjs.length - 1);
      var rowText = lineObjs[i].trimEnd >= 0 ? full.slice(strip, lineObjs[i].trimEnd) : full.slice(strip);
      rows.push({ line: l, row: lineObjs[i].row, strStart: text.length,
        strLen: rowText.length, cellStart: seg.lo + strip, cellLo: seg.lo, cellEnd: seg.hi });
      text += rowText;
    }
    return { text: text, startRow: lineObjs.length ? lineObjs[0].row : startRow, rows: rows };
  }

  function _getLogicalLine(buffer, bufRow) {
    var strict = _strictRows(buffer, bufRow);
    return _buildLogical(strict.objs, strict.startRow);
  }

  // The column `chars` string characters after cell `col`. A wide glyph is one
  // character over two cells; a glyph outside the BMP is two characters in one.
  function _advanceCol(line, col, chars) {
    var lineLen = line.length;
    while (chars > 0 && col < lineLen) {
      var cell = line.getCell(col);
      var glyph = cell && typeof cell.getChars === 'function' ? cell.getChars() : '';
      col += cell ? (cell.getWidth() || 1) : 1;
      chars -= glyph.length || 1;
    }
    return col;
  }

  // --- Rows a program wrapped by itself ---
  //
  // A TUI (Claude Code, Codex, an editor) wraps its own text and writes each
  // row separately, so neither tmux nor xterm knows the rows belong together,
  // and the continuation comes with an indent or a box edge in front. What
  // such a seam looks like is known, though: a program only breaks a word
  // where its row is full, or at a break opportunity such as `/` or `-`.
  //
  // _looseSeam reads two rows that way and says how sure it is:
  //   strong - the row is full at the right edge of its block and the token
  //            would not have fitted on one row; or the row ends at a break
  //            opportunity and what follows could not have fitted after it.
  //   weak   - it could be one token.
  // _linkLine then decides. A path is asked about on the pane's machine: the
  // joined path existing joins the rows, and either row's own path existing
  // keeps them apart; only when nothing exists (or nobody can say) does a
  // strong seam join on its looks. A URL has nothing to be checked against,
  // so it joins on a strong seam only. The strict rules above stay as they
  // are and need no confirmation.

  var FRAME_CLASS = '\\u2500-\\u259f';        // box drawing and block elements
  var GUTTER_RE = new RegExp('^[\\s' + FRAME_CLASS + ']*');
  var GUTTER_FRAME_RE = new RegExp('[' + FRAME_CLASS + '](\\s*)$');
  var RIGHT_FRAME_RE = new RegExp('(\\s*)[' + FRAME_CLASS + '][\\s' + FRAME_CLASS + ']*$');
  var FRAME_GLYPH_RE = new RegExp('[' + FRAME_CLASS + ']');
  var CJK_IDEOGRAPH_RE = /[一-鿿]/;
  var LOOSE_MAX_MARKER = 8;   // `10. `, `- [ ] `: how far left of its continuation a first row may start
  var LOOSE_MAX_TOKEN = 2048;
  var LOOSE_EDGE_MARGIN = 8;  // the right margin a TUI keeps
  var LOOSE_BLOCK_ROWS = 6;   // neighbours that show where a block's text ends
  var LOOSE_MAX_ROWS = 12;    // rows one link may be put together from
  // Where a wrapper that breaks inside a path may do so (Unicode line breaking
  // as Codex's textwrap applies it): after a `/` that a letter follows, after
  // a hyphen between letters or digits, and next to an ideograph.
  var BREAK_SEAM_RE = /\/[A-Za-z_]$|[A-Za-z0-9]-[A-Za-z0-9]$/;
  var PIECE_END_RE = /\/(?=[A-Za-z_])|[A-Za-z0-9]-(?=[A-Za-z0-9])|(?=[一-鿿])/;

  // What such a wrapper keeps together at the start of `head`: the text up to
  // its first break opportunity.
  function _firstPiece(head) {
    var m = PIECE_END_RE.exec(head);
    return m ? head.slice(0, m.index + m[0].length) : head;
  }

  // A segment without its frame: content is text[start, end), string indices
  // from the segment's first cell. padLeft / padRight count the spaces between
  // a frame glyph (or the line that bounds the segment) and the content, -1
  // without one; `divider` says the right one is the segment's bounding line.
  // The left gutter is spaces and frame glyphs, one cell each, so `start` is a
  // column offset as well as a string index.
  function _rowContent(line, seg) {
    seg = seg || _wholeSeg(line);
    var raw = _segText(line, seg, false);
    var text = raw.replace(/\s+$/, '');
    var gutter = GUTTER_RE.exec(text)[0];
    var start = gutter.length;
    var end = text.length;
    var padRight = -1;
    var divider = false;
    var right = RIGHT_FRAME_RE.exec(text);
    if (right) {
      end = Math.max(start, right.index);
      padRight = right[1].length;
    } else if (seg.hi < line.length) {
      padRight = raw.length - text.length;
      divider = true;
    }
    var left = GUTTER_FRAME_RE.exec(gutter);
    var padLeft = left ? left[1].length : seg.lo > 0 ? gutter.length : -1;
    return { text: text, start: start, end: end, padLeft: padLeft, padRight: padRight, divider: divider };
  }

  // As far as the screen shows, column `endCol` is where this block's text
  // ends: none of the rows around reaches further right in the same segment.
  // Blank rows, rules and rows laid out otherwise bound the block.
  function _isBlockEdge(buffer, row, endCol, seg) {
    for (var dir = -1; dir <= 1; dir += 2) {
      var r = dir < 0 ? row - 1 : row + 1;
      for (var n = 0; n < LOOSE_BLOCK_ROWS; n++, r += dir) {
        var line = r >= 0 ? buffer.getLine(r) : null;
        if (!line || !_segmentLike(line, seg)) break;
        var content = _rowContent(line, seg);
        if (content.end <= content.start) break;
        if (_advanceCol(line, seg.lo, content.end) > endCol) return false;
      }
    }
    return true;
  }

  // The hard newline between buffer rows `row` and `row + 1`. Returns null when
  // the two rows are not one token, else
  //   strip, end - what to leave out of the row below, where the row above ends
  //   strong     - see above
  //   url        - a URL may join here: strong, and either the edge is exact
  //                (the terminal's or a box's) or what follows reads like the
  //                rest of a URL and not like the next word of a sentence
  //   tail, head - the two halves, for _seamFragments
  // Both rows are read in segment `seg` (the upper row's first when none is
  // given); without that segment in both, there is no seam.
  function _looseSeam(buffer, row, seg) {
    if (typeof LinkDetect === 'undefined') return null;
    var above = buffer.getLine(row);
    var below = buffer.getLine(row + 1);
    if (!above || !below || below.isWrapped) return null;
    seg = seg || _defaultSeg(above);
    if (!_segmentLike(above, seg) || !_segmentLike(below, seg)) return null;
    var a = _rowContent(above, seg);
    var b = _rowContent(below, seg);
    if (a.end <= a.start || b.end <= b.start) return null;
    // A rule, or a pane's top border with its title, neither goes on from the
    // row above nor into the row below.
    if (RULE_RE.test(b.text.slice(0, b.start))
      || (RULE_RE.test(a.text.slice(0, a.start)) && RULE_RE.test(a.text.slice(a.end)))) return null;
    // In a pane of a split window tmux breaks a long line at the pane's edge
    // and cannot tell the terminal: the row is full to the edge, and the rest
    // starts in the pane's first column, wherever the line itself started.
    var reachesEdge = a.divider ? a.padRight === 0 : a.padRight < 0 && _segFull(above, seg);
    var inPane = seg.lo > 0 || seg.hi < above.length;
    var paneWrap = inPane && reachesEdge && b.start === 0;
    // Otherwise a first row starts where its continuation does, or left of it by a marker.
    if (!paneWrap && (a.start > b.start || b.start - a.start > LOOSE_MAX_MARKER)) return null;
    var aText = a.text.slice(a.start, a.end);
    var bText = b.text.slice(b.start, b.end);
    var tail = /\S+$/.exec(aText);
    var head = /^\S+/.exec(bText);
    if (!tail || !head) return null;
    tail = tail[0];
    head = head[0];
    if (tail.length > LOOSE_MAX_TOKEN || head.length > LOOSE_MAX_TOKEN) return null;
    // What the row below starts with has to read as the rest of a token: not
    // punctuation alone, and not the start of a link of its own.
    var cjkLead = CJK_IDEOGRAPH_RE.test(head.charAt(0));
    if (!cjkLead && !/[A-Za-z0-9_.\/~\-%?=&#]/.test(head.charAt(0))) return null;
    if (!/[A-Za-z0-9一-鿿]/.test(head)) return null;
    if (/^(?:[A-Za-z][A-Za-z0-9+.\-]*:\/\/|www\.|~\/|\.{1,2}\/|[A-Za-z]:[\\\/])/i.test(head)) return null;
    // And one link has to run across the seam.
    var seamAt = tail.length;
    var spans = LinkDetect.findLinks(tail + head).some(function (m) {
      return m.start < seamAt && m.end > seamAt;
    });
    if (!spans) return null;

    var endCol = _advanceCol(above, seg.lo, a.end);
    var headCol = seg.lo + b.start;
    // A wrapper moves a word that fits to the next row whole; it only breaks
    // one that is longer than the row. With the row above full, the token is
    // that long exactly when what continues it is wider than what precedes it.
    var lead = Math.max(0, _advanceCol(above, seg.lo, a.end - tail.length) - headCol);
    var longer = _advanceCol(below, headCol, head.length) - headCol > lead;
    // Where the row above ends: the terminal's last column or a pane's edge,
    // flush against a box (with the padding the row below shows), or the
    // block's own edge.
    var exact = reachesEdge
      || (a.padRight >= 0 && b.padLeft >= 0 && (a.padRight === 0 || a.padRight === b.padLeft));
    var blockEdge = null;
    var atBlockEdge = function () {
      if (blockEdge === null) blockEdge = _isBlockEdge(buffer, row, endCol, seg);
      return blockEdge;
    };
    var edge = exact || (a.padRight < 0 && seg.hi - endCol <= LOOSE_EDGE_MARGIN && atBlockEdge());
    // `es/12345`, `ing-started`, `v2`: not `for` or `and.`
    var rest = /[\/.\-_=&?%#~+0-9]/.test(head.replace(/[.,;:!?)\]}>'"]+$/, ''));
    // A wrapper that breaks after `/` and `-` leaves its row short instead: the
    // row ends at the last break before the piece that no longer fitted. So
    // when the piece the row below starts with would have run past the right
    // edge, the break was the wrapper's, wherever the row above ends. A plain
    // word there is more likely the sentence going on after a directory.
    var limit = a.padRight < 0 ? seg.hi
      : _advanceCol(above, seg.lo, a.end + a.padRight) - Math.max(0, b.padLeft);
    var forced = !cjkLead && rest && BREAK_SEAM_RE.test(tail.slice(-2) + head.charAt(0))
      && endCol + _advanceCol(below, headCol, _firstPiece(head).length) - headCol > limit;
    var full = !cjkLead && longer && edge;
    // tmux breaks anywhere, a word as well; text that starts with an ideograph
    // after a full row is still more likely prose.
    var wrapped = !cjkLead && paneWrap;
    if (!full && !forced && !edge && !LinkDetect.shouldJoinHardWrap(aText, true, bText) && !(longer && atBlockEdge())) {
      return null;
    }
    // A URL has nothing to be checked against, and one that ends in `/` is
    // complete as often as not: only a full row joins it.
    return { strip: b.start, end: a.end, strong: full || forced || wrapped,
      url: (full && (exact || rest)) || wrapped, tail: tail, head: head };
  }

  // What the rows of a seam name when each is read on its own: the path that
  // ends the row above and the one that starts the row below.
  function _seamFragments(seam) {
    var paths = [];
    var tails = LinkDetect.findLinks(seam.tail);
    var last = tails[tails.length - 1];
    if (last && last.kind !== 'web') paths.push(last.text);
    var first = LinkDetect.findLinks(seam.head)[0];
    if (first && first.kind !== 'web' && first.start === 0) paths.push(first.text);
    return paths;
  }

  // The strict rows, extended at both ends across the seams _looseSeam accepts.
  // A row reached that way carries `loose`; _linkLine decides whether it stays.
  function _looseRows(buffer, bufRow, seg) {
    var objs = _strictRows(buffer, bufRow, seg).objs;
    if (!objs.length) return objs;
    var added = 0;
    var seam, r, ln, s, cur;
    while (added < LOOSE_MAX_ROWS && objs[0].row > 0 && (seam = _looseSeam(buffer, objs[0].row - 1, objs[0].seg))) {
      objs[0].stripChars = seam.strip;
      objs[0].loose = seam;
      r = objs[0].row - 1;
      var head = [{ line: buffer.getLine(r), row: r, seg: objs[0].seg, stripChars: 0, trimEnd: seam.end }];
      while (head[0].line.isWrapped && head[0].seg.lo === 0 && r > 0
        && (ln = buffer.getLine(r - 1)) && (s = _lastSegment(ln))) {
        r--;
        head.unshift({ line: ln, row: r, seg: s, stripChars: 0, trimEnd: -1 });
      }
      objs = head.concat(objs);
      added++;
    }
    while (added < LOOSE_MAX_ROWS && (seam = _looseSeam(buffer, objs[objs.length - 1].row, objs[objs.length - 1].seg))) {
      objs[objs.length - 1].trimEnd = seam.end;
      r = objs[objs.length - 1].row + 1;
      cur = { line: buffer.getLine(r), row: r, seg: objs[objs.length - 1].seg, stripChars: seam.strip, trimEnd: -1, loose: seam };
      objs.push(cur);
      for (r++; r < buffer.length && (ln = buffer.getLine(r)) && ln.isWrapped
        && cur.seg.hi === cur.line.length && (s = _firstSegment(ln)); r++) {
        cur = { line: ln, row: r, seg: s, stripChars: 0, trimEnd: -1 };
        objs.push(cur);
      }
      added++;
    }
    return objs;
  }

  // The logical line the links on `bufRow` are read from.
  //
  // lookup(path) says whether a path exists: true, false, or undefined when
  // that is not known. While `settled` is false an unknown path is returned
  // in `pending` and its seam is left out for now: an unconfirmed guess never
  // changes what the strict rules found. Once the machine has been asked
  // (`settled`), unknown means nobody can say, and a strong seam goes by its
  // looks. A seam no link runs across is always left out. The row is read in
  // segment `seg`, or in its first one.
  function _linkLine(buffer, bufRow, lookup, settled, seg) {
    var objs = _looseRows(buffer, bufRow, seg);
    var logical = _buildLogical(objs, bufRow);
    var pending = [];
    if (!objs.some(function (obj) { return obj.loose; })) return { logical: logical, pending: pending };
    var ask = function (path) {
      var known = lookup ? lookup(path) : undefined;
      if (known === undefined && !settled && pending.indexOf(path) < 0) pending.push(path);
      return known;
    };
    var links = LinkDetect.findLinks(logical.text);
    var cut = {};
    var anyCut = false;
    var at = -1;
    for (var i = 0; i < objs.length; i++) {
      if (objs[i].row === bufRow) at = i;
      var seam = objs[i].loose;
      if (!seam) continue;
      var seamAt = logical.rows[i].strStart;
      var link = null;
      for (var j = 0; j < links.length && !link; j++) {
        if (links[j].start < seamAt && links[j].end > seamAt) link = links[j];
      }
      var keep = false;
      if (link && link.kind === 'web') {
        keep = seam.url;
      } else if (link) {
        var joined = ask(link.text);
        if (joined === true) {
          keep = true;
        } else if (seam.strong) {
          // A row that names a file by itself was not broken, however full it
          // looks; a false join there would take away a link that works.
          var apart = _seamFragments(seam).map(ask);
          var open = !settled && (joined === undefined || apart.indexOf(undefined) >= 0);
          keep = !open && apart.indexOf(true) < 0;
        }
      }
      if (!keep) { cut[i] = true; anyCut = true; }
    }
    if (!anyCut || at < 0) return { logical: logical, pending: pending };
    // Back to the rows between two rejected seams, each read whole again.
    var lo = at;
    while (lo > 0 && !cut[lo]) lo--;
    var hi = at;
    while (hi < objs.length - 1 && !cut[hi + 1]) hi++;
    var kept = objs.slice(lo, hi + 1).map(function (obj) {
      return { line: obj.line, row: obj.row, seg: obj.seg, stripChars: obj.stripChars, trimEnd: obj.trimEnd };
    });
    if (cut[lo]) kept[0].stripChars = 0;
    if (hi < objs.length - 1) kept[kept.length - 1].trimEnd = -1;
    return { logical: _buildLogical(kept, bufRow), pending: pending };
  }

  // The logical lines the links on row `bufRow` are read from, one for each
  // segment with text, and every path still to be asked about. `parts` keeps
  // each segment with its own: in a split window each is another pane, and a
  // relative path means something else in each. lookupFor(seg), when given,
  // is the lookup for that segment's pane.
  function _rowLinkLines(buffer, bufRow, lookup, settled, lookupFor) {
    var out = { lines: [], pending: [], parts: [] };
    var line = buffer.getLine(bufRow);
    if (!line) return out;
    _segmentsOf(line).forEach(function (seg) {
      if (!/\S/.test(_segText(line, seg, false))) return;
      var read = _linkLine(buffer, bufRow, lookupFor ? lookupFor(seg) : lookup, settled, seg);
      out.lines.push(read.logical);
      out.parts.push({ seg: seg, logical: read.logical, pending: read.pending });
      read.pending.forEach(function (path) {
        if (out.pending.indexOf(path) < 0) out.pending.push(path);
      });
    });
    return out;
  }

  // --- Which pane a link is in ---
  //
  // In a split window the screen shows every pane, and a relative path means
  // what it means in the pane it is printed in. tmux reports where each pane
  // is in the window (the workspace API's `geometry`, in cells); the screen
  // adds the status line when it is on top, and that offset is read off the
  // screen: it is where the borders between the panes are drawn.

  var LAYOUT_FRESH_MS = 3000;
  var LAYOUT_MAX_OFFSET = 5;          // tmux shows at most five status lines
  var DIVIDER_CELL_RE = new RegExp(DIVIDER_RE.source);
  var RULE_START_RE = new RegExp('^\\s*' + RULE_RE.source);

  // The pane layout of the window a terminal shows, fetched with
  // fetchPanes() and kept briefly; null without a way to fetch it. A failed
  // fetch counts as no layout until it is due again.
  function _paneLayout(term, fetchPanes) {
    if (typeof fetchPanes !== 'function') return null;
    var panes = null;
    var at = 0;
    var size = '';
    var flight = null;
    var sizeOf = function () { return term.cols + 'x' + term.rows; };
    var fresh = function () {
      return panes && Date.now() - at < LAYOUT_FRESH_MS && size === sizeOf() ? panes : null;
    };
    return {
      fresh: fresh,
      load: function () {
        var known = fresh();
        if (known) return Promise.resolve(known);
        if (!flight) {
          var asked = sizeOf();
          flight = Promise.resolve().then(fetchPanes).then(function (list) {
            return Array.isArray(list) ? list : [];
          }, function () { return []; }).then(function (list) {
            panes = list;
            at = Date.now();
            size = asked;
            flight = null;
            return list;
          });
        }
        return flight;
      },
    };
  }

  function _geometryOf(pane) {
    var g = pane && pane.geometry;
    return g && [g.x, g.y, g.width, g.height].every(function (n) { return typeof n === 'number' && n >= 0; }) ? g : null;
  }

  // Rows of status line above the window: the offset at which the most
  // borders (a horizontal line just above or below a pane) are on screen.
  function _layoutOffset(list, buffer) {
    var base = buffer.baseY || 0;
    var best = 0;
    var bestScore = 0;
    for (var off = 0; off <= LAYOUT_MAX_OFFSET; off++) {
      var score = 0;
      for (var i = 0; i < list.length; i++) {
        var g = _geometryOf(list[i]);
        var rows = [g.y - 1, g.y + g.height];
        for (var k = 0; k < rows.length; k++) {
          var line = rows[k] + off >= 0 ? buffer.getLine(base + rows[k] + off) : null;
          if (line && RULE_START_RE.test(line.translateToString(false, g.x, g.x + g.width))) score++;
        }
      }
      if (score > bestScore) { best = off; bestScore = score; }
    }
    return best;
  }

  // The layout is that of the screen: every pane that does not start at the
  // left edge has a vertical border just left of it. A zoomed window, another
  // window or borders drawn otherwise do not pass.
  function _layoutOnScreen(list, buffer, off) {
    var base = buffer.baseY || 0;
    return list.every(function (pane) {
      var g = _geometryOf(pane);
      if (g.x === 0) return true;
      var line = buffer.getLine(base + off + g.y + Math.floor(g.height / 2));
      return !!line && DIVIDER_CELL_RE.test(line.translateToString(false, g.x - 1, g.x));
    });
  }

  // The id of the pane cell (col, bufRow) is in, or null when that cannot be
  // told (a border, a layout that is not the screen's).
  function _paneAt(panes, buffer, col, bufRow) {
    var list = (panes || []).filter(function (pane) { return pane && pane.id && _geometryOf(pane); });
    if (list.length === 1) return list[0].id;
    if (!list.length) return null;
    var off = _layoutOffset(list, buffer);
    if (!_layoutOnScreen(list, buffer, off)) return null;
    var row = bufRow - (buffer.baseY || 0) - off;
    var inside = list.filter(function (pane) {
      var g = _geometryOf(pane);
      return col >= g.x && col < g.x + g.width && row >= g.y && row < g.y + g.height;
    });
    return inside.length === 1 ? inside[0].id : null;
  }

  // Convert a string offset in the merged logical line to { y (1-based
  // lineNumber), x (1-based terminal column) }, correctly handling wide
  // (CJK) characters by walking cells.
  function _logicalStrOffsetToTermPos(rows, strOffset) {
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (strOffset < r.strStart + r.strLen || i === rows.length - 1) {
        var strInRow = Math.max(0, Math.min(strOffset - r.strStart, r.strLen));
        return { y: r.row + 1, x: _advanceCol(r.line, r.cellStart || 0, strInRow) + 1 };
      }
    }
    var last = rows[rows.length - 1];
    return { y: last.row + 1, x: last.line.length + 1 };
  }

  // A link that runs over rows of a pane or a box, as one range per row, or
  // null for any other link. xterm takes a range as every cell from its start
  // to its end, which here would take in the pane beside it or the box's
  // edges: hovering over the next pane would open this link.
  function _rowRanges(rows, f) {
    var spanned = rows.filter(function (r) {
      return r.strLen > 0 && r.strStart < f.endCol && r.strStart + r.strLen > f.startCol;
    });
    if (spanned.length < 2) return null;
    if (!spanned.some(function (r) { return r.cellLo > 0 || r.cellEnd < r.line.length; })) return null;
    return spanned.map(function (r) {
      var start = _logicalStrOffsetToTermPos(rows, Math.max(f.startCol, r.strStart));
      var end = _logicalStrOffsetToTermPos(rows, Math.min(f.endCol, r.strStart + r.strLen) - 1);
      return { start: start, end: { y: end.y, x: Math.max(end.x, start.x) } };
    });
  }

  // --- Open from tmux paste buffer ---

  function _cleanBufferText(text) {
    // Join wrapped/indented lines, strip :line:col suffix
    var cleaned = text.split('\n').map(function (l) { return l.trim(); }).filter(Boolean).join('');
    cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '');
    cleaned = cleaned.replace(/\(\d+(?:,\d+)?\)$/, '');
    return cleaned;
  }

  function openFromBuffer(paneId) {
    var source = _sourceForPane(paneId);
    paneId = source.paneId;
    var _authHeaders = typeof Auth !== 'undefined' ? Auth.headers() : {};
    // No usable path → open the pane's cwd. '.' is resolved server-side against
    // #{pane_current_path} (resolveInputPath).
    var openCwd = function () { openFile('.', paneId, { source: source }); };
    fetch(_machine(source) + '/api/files/tmux-buffer', { headers: _authHeaders })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        var p = (res && res.success && res.data && res.data.path) ? res.data.path : '';
        if (!p) { openCwd(); return; }
        // The buffer endpoint hands back its raw text as "path" with no
        // validation, so confirm it resolves to a real file/dir before opening;
        // otherwise (clipboard has no matching path) fall back to the cwd.
        var probe = (typeof LinkDetect !== 'undefined') ? LinkDetect.parseLineRef(p).path : p;
        var qs = '?path=' + encodeURIComponent(probe)
          + (paneId ? '&paneId=' + encodeURIComponent(paneId) : '');
        fetch(_machine(source) + '/api/files/info' + qs, { headers: _authHeaders })
          .then(function (r) { return r.json(); })
          .then(function (info) {
            if (info && info.success) { openFile(p, paneId, { source: source }); } else { openCwd(); }
          })
          .catch(openCwd);
      })
      .catch(openCwd);
  }

  // --- Link Provider ---

  // Dispatch a matched link by kind. Web opens a browser tab; file opens the
  // preview; ambiguous (e.g. example.com) asks the user which one (project rule:
  // don't guess URL-vs-file — let the user choose).
  function _activateLink(f, paneId, source) {
    if (f.unverified) { _activateUnverified(f, paneId, source); return; }
    if (f.kind === 'web') { _openWeb(f.href); return; }
    if (f.kind === 'ambiguous') { _showLinkChooser(f, paneId, source); return; }
    openFile(f.text, paneId, { lineRef: f.lineRef, markdownFragment: f.fragment || null, source: source });
  }

  // --- Does a path exist? ---
  //
  // What decides the seams _linkLine is not sure about. Answers are kept
  // briefly: xterm asks for a row's links again on every repaint under the
  // pointer, and a file an agent just named may be created a moment later.

  var EXISTS_OK_MS = 60000;
  var EXISTS_MISS_MS = 8000;
  var EXISTS_WAIT_MS = 2500;          // a slow machine must not hold the links back
  var EXISTS_MAX_PATHS = 8;
  var EXISTS_CACHE_MAX = 400;
  var EXISTS_UNSUPPORTED_MS = 300000; // a Node from before /api/files/exists
  var _existsCache = new Map();
  var _existsFlights = new Map();
  var _existsUnsupported = new Map();

  function _existsKey(machine, paneId, path) {
    return machine + '\n' + (paneId || '') + '\n' + path;
  }

  // true / false, or undefined when there is no fresh answer.
  function _knownToExist(machine, paneId, path) {
    var hit = _existsCache.get(_existsKey(machine, paneId, path));
    if (!hit || Date.now() - hit.at > (hit.ok ? EXISTS_OK_MS : EXISTS_MISS_MS)) return undefined;
    return hit.ok;
  }

  // Asks the pane's machine about `paths` and settles once the answers are in
  // the cache, or once it is clear there will be none. Never rejects.
  function _checkExists(machine, paneId, paths) {
    if (typeof fetch !== 'function' || !paths.length) return Promise.resolve();
    if ((_existsUnsupported.get(machine) || 0) > Date.now()) return Promise.resolve();
    var wanted = paths.slice(0, EXISTS_MAX_PATHS);
    var flightKey = _existsKey(machine, paneId, wanted.join('\n'));
    var flying = _existsFlights.get(flightKey);
    if (flying) return flying;
    var query = wanted.map(function (path) { return 'path=' + encodeURIComponent(path); });
    if (paneId) query.unshift('paneId=' + encodeURIComponent(paneId));
    var done = function () { _existsFlights.delete(flightKey); };
    var flight;
    try {
      flight = Promise.resolve(fetch(machine + '/api/files/exists?' + query.join('&'), {
        headers: typeof Auth !== 'undefined' ? Auth.headers() : {},
        cache: 'no-store',
      })).then(function (response) {
        if (response.status === 404) _existsUnsupported.set(machine, Date.now() + EXISTS_UNSUPPORTED_MS);
        return response.ok ? response.json() : null;
      }).then(function (result) {
        var list = result && result.success && result.data && result.data.exists;
        if (!Array.isArray(list)) return;
        if (_existsCache.size > EXISTS_CACHE_MAX) _existsCache.clear();
        var now = Date.now();
        wanted.forEach(function (path, i) {
          _existsCache.set(_existsKey(machine, paneId, path), { ok: list[i] === true, at: now });
        });
      }).catch(function () { /* no answer: the seams stay as the strict rules left them */ }).then(done);
    } catch (_) {
      return Promise.resolve();
    }
    _existsFlights.set(flightKey, flight);
    return flight;
  }

  function _withinWait(promise) {
    return new Promise(function (resolve) {
      var timer = setTimeout(resolve, EXISTS_WAIT_MS);
      promise.then(function () { clearTimeout(timer); resolve(); });
    });
  }

  // A tap cannot wait for the answer (the terminal needs its focus in the
  // gesture), so hitTest hands over the joined path unconfirmed, with what the
  // strict rules found under the finger to fall back on. Without that, the
  // joined path is still the best reading of what was tapped.
  function _activateUnverified(f, paneId, source) {
    var origin = source || _sourceForPane(paneId);
    var machine = _machine(origin);
    _withinWait(_checkExists(machine, origin.paneId, [f.text])).then(function () {
      var known = _knownToExist(machine, origin.paneId, f.text);
      if (known === true || !f.fallback || (known === undefined && f.strong)) {
        openFile(f.text, paneId, { lineRef: f.lineRef, markdownFragment: f.fragment || null, source: source });
      } else {
        _activateLink(f.fallback, paneId, source);
      }
    });
  }

  // --- OSC 8 hyperlinks ---
  //
  // A program that marks its own links (tmux forwards them to the panel's
  // clients, see lib/terminal/hyperlinks.js) says where each one leads, on
  // every cell of it: no guess from the text, and no wrap can break it. xterm
  // asks for these before the provider below.
  // actOnPane(col, bufRow, action) runs action(paneId, source) for the pane
  // the link's first cell is in.
  function _hyperlinkHandler(term, actOnPane, isCurrent) {
    return {
      // file: links and the bare paths some programs emit are the point.
      allowNonHttpProtocols: true,
      activate: function (_event, uri, range) {
        var target = typeof LinkDetect !== 'undefined' ? LinkDetect.parseHyperlink(uri) : null;
        if (!target) return;
        // Like a detected link: window.open stays inside the click.
        if (target.kind === 'web') { _openWeb(target.href); return; }
        if (target.kind !== 'file') {
          if (window._showToast) window._showToast('面板不打开 ' + target.text + ': 链接');
          return;
        }
        if (isCurrent && !isCurrent()) {
          if (window._showToast) window._showToast('终端来源尚未确认，请连接后重试');
          return;
        }
        var start = range && range.start ? range.start : { x: 0, y: 0 };
        actOnPane(start.x - 1, start.y - 1, function (pane, source) {
          _activateLink({ kind: 'file', text: target.text, lineRef: target.lineRef, fragment: target.fragment || null }, pane, source);
        });
      },
      // The text on screen is the program's choice; show where the link goes.
      hover: function (_event, uri, range) {
        if (term.element) term.element.title = uri;
        _underlineRows(term, _hyperlinkRows(term, uri, range));
      },
      leave: function () {
        if (term.element) term.element.removeAttribute('title');
        _underlineRows(term, []);
      },
    };
  }

  // xterm reports the cells a hyperlink has on one row as a link of their own,
  // so under the pointer only that row is underlined, although every row
  // opens the same address. The other rows are found and underlined here.

  // xterm's own provider of hyperlinks, or null in a build that keeps it
  // elsewhere: then one row is underlined, as xterm does by itself.
  function _hyperlinkProvider(term) {
    try {
      var list = term._core._linkProviderService.linkProviders;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i]._oscLinkService && typeof list[i].provideLinks === 'function') return list[i];
      }
    } catch (_) { /* not this build */ }
    return null;
  }

  // From cell `col` on in direction `dir` the row holds nothing but padding,
  // up to its end or to a frame (a box, the border of a tmux pane).
  function _onlyPadding(line, col, dir) {
    for (; col >= 0 && col < line.length; col += dir) {
      var cell = line.getCell(col);
      var glyph = cell ? cell.getChars() : '';
      if (glyph && glyph !== ' ') return FRAME_GLYPH_RE.test(glyph);
    }
    return true;
  }

  // The cells the hyperlink to `uri` has on the rows around `range` (its cells
  // on one row, as xterm counts them: from 1, both ends included). A row
  // belongs to the same link when it carries the same address, the upper of
  // two rows ends with it and the lower one starts with it.
  function _hyperlinkRows(term, uri, range) {
    var provider = _hyperlinkProvider(term);
    var buffer = term.buffer && term.buffer.active;
    if (!provider || !buffer || !range) return [];
    var linksOn = function (y) {
      var found = [];
      try {
        provider.provideLinks(y, function (links) { found = links || []; });
      } catch (_) { found = []; }
      return found;
    };
    var rows = [];
    [1, -1].forEach(function (dir) {
      var cur = range;
      for (var n = 0; n < LOOSE_MAX_ROWS; n++) {
        var here = buffer.getLine(cur.start.y - 1);
        var there = buffer.getLine(cur.start.y - 1 + dir);
        if (!here || !there) return;
        if (!_onlyPadding(here, dir > 0 ? cur.end.x : cur.start.x - 2, dir)) return;
        var next = null;
        linksOn(cur.start.y + dir).forEach(function (link) {
          if (next || link.text !== uri) return;
          if (_onlyPadding(there, dir > 0 ? link.range.start.x - 2 : link.range.end.x, -dir)) next = link.range;
        });
        if (!next) return;
        rows.push(next);
        cur = next;
      }
    });
    return rows;
  }

  var _linkUnderlines = typeof WeakMap === 'function' ? new WeakMap() : null;

  // Underline `ranges` the way xterm underlines the row under the pointer, in
  // place of whatever this terminal had underlined before.
  function _underlineRows(term, ranges) {
    if (!_linkUnderlines) return;
    (_linkUnderlines.get(term) || []).forEach(function (bar) { bar.remove(); });
    _linkUnderlines.delete(term);
    var screen = ranges.length && term.element && typeof term.element.querySelector === 'function'
      ? term.element.querySelector('.xterm-screen') : null;
    if (!screen) return;
    var box = screen.getBoundingClientRect();
    var cellWidth = box.width / term.cols;
    var cellHeight = box.height / term.rows;
    if (!(cellWidth > 0) || !(cellHeight > 0)) return;
    var first = term.buffer.active.viewportY;
    var color = (term.options && term.options.theme && term.options.theme.foreground) || 'currentColor';
    var ratio = window.devicePixelRatio || 1;
    var bars = [];
    ranges.forEach(function (range) {
      var row = range.start.y - 1 - first;
      if (row < 0 || row >= term.rows) return;
      var bar = document.createElement('div');
      bar.style.cssText = 'position:absolute;pointer-events:none;z-index:6;height:1px;'
        + 'left:' + (range.start.x - 1) * cellWidth + 'px;'
        + 'top:' + ((row + 1) * cellHeight - 1 - 1 / ratio) + 'px;'
        + 'width:' + (range.end.x - range.start.x + 1) * cellWidth + 'px';
      bar.style.background = color;
      screen.appendChild(bar);
      bars.push(bar);
    });
    if (bars.length) _linkUnderlines.set(term, bars);
  }

  function _openWeb(href) {
    // Only ever open http(s) — defensive gate against a future caller passing a
    // javascript:/data: href (detectors only ever emit http(s) today).
    if (href && /^https?:\/\//i.test(href)) window.open(href, '_blank', 'noopener');
  }

  function _showLinkChooser(f, paneId, source) {
    var opener = document.activeElement;
    var ov = document.createElement('div');
    ov.className = 'fp-overlay fp-chooser';
    var box = document.createElement('div');
    box.className = 'fp-chooser-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '选择打开方式');
    var q = document.createElement('div');
    q.className = 'fp-chooser-q';
    q.textContent = f.text;
    var sub = document.createElement('div');
    sub.className = 'fp-chooser-sub';
    sub.textContent = '作为网址还是文件打开？';
    var row = document.createElement('div');
    row.className = 'fp-chooser-actions';
    var web = document.createElement('button');
    web.type = 'button';
    web.className = 'fp-btn fp-chooser-btn';
    web.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>'
      + '<span>网址</span>';
    var file = document.createElement('button');
    file.type = 'button';
    file.className = 'fp-btn fp-chooser-btn';
    file.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>'
      + '<span>文件</span>';
    function closeChooser(restoreFocus) {
      ov.remove();
      if (restoreFocus && opener && opener.isConnected && !opener.disabled && typeof opener.focus === 'function') {
        opener.focus();
      }
    }
    ov.addEventListener('click', function (e) { if (e.target === ov) closeChooser(true); });
    web.addEventListener('click', function () {
      closeChooser(false);
      _openWeb(f.href || (typeof LinkDetect !== 'undefined' ? LinkDetect.computeHref(f.text) : 'https://' + f.text));
    });
    file.addEventListener('click', function () {
      closeChooser(false);
      openFile(f.text, paneId, { source: source });
    });
    row.appendChild(web);
    row.appendChild(file);
    box.appendChild(q);
    box.appendChild(sub);
    box.appendChild(row);
    ov.appendChild(box);
    document.body.appendChild(ov);
    web.focus();
    ov.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeChooser(true);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        (document.activeElement === web ? file : web).focus();
      }
    });
  }

  function _resolvePaneForAction(paneId, resolvePaneId, action) {
    if (typeof resolvePaneId !== 'function') return action(paneId);
    var resolved;
    try {
      resolved = resolvePaneId();
    } catch (_) {
      return action(paneId);
    }
    return Promise.resolve(resolved).then(
      function (livePaneId) { return action(livePaneId || paneId); },
      function () { return action(paneId); }
    );
  }

  // options.panes(), when the terminal shows a whole tmux window, resolves to
  // that window's panes as the workspace API lists them; a relative path is
  // then resolved in the pane it is printed in. Without it, in the pane this
  // terminal was given (or the one resolvePaneId names).
  function registerLinkProvider(term, paneId, resolvePaneId, source, options) {
    var origin = source ? { serverId: source.serverId, paneId: source.paneId || paneId } : null;
    var isCurrent = source && typeof source.isCurrent === 'function' ? source.isCurrent : null;
    var layout = _paneLayout(term, options && options.panes);
    // action(paneId, source) for the pane of cell (col, bufRow).
    var actOnPane = function (col, bufRow, action) {
      var given = function () {
        _resolvePaneForAction(paneId, resolvePaneId, function (livePaneId) {
          action(origin ? origin.paneId : livePaneId, origin);
        });
      };
      if (!layout) return given();
      layout.load().then(function (panes) {
        var pane = _paneAt(panes, term.buffer.active, col, bufRow);
        if (!pane) return given();
        action(pane, origin ? { serverId: origin.serverId, paneId: pane } : null);
      });
    };
    // Hyperlinks the program marked itself. Set here and not at construction:
    // this is where the pane and its machine are known.
    try {
      if (term.options) term.options.linkHandler = _hyperlinkHandler(term, actOnPane, isCurrent);
    } catch (_) { /* a terminal without the option only has detected links */ }
    var latest = 0;
    var scrollSub = term.onScroll ? term.onScroll(function () { _underlineRows(term, []); }) : null;
    var el = term.element;
    var onMouseLeave = function () { _underlineRows(term, []); };
    if (el && el.addEventListener) el.addEventListener('mouseleave', onMouseLeave);
    var registration = term.registerLinkProvider({
      provideLinks: function (lineNumber, callback) {
        var seq = ++latest;
        var bufRow = lineNumber - 1;
        // Paths are checked where the pane runs, against its directory.
        var where = origin || _sourceForPane(paneId);
        var machine = _machine(where);
        // The pane a segment of this row is in; null while the layout that
        // says so has not arrived, and nothing is known about its paths then.
        var paneFor = function (panes, seg) {
          if (!layout) return where.paneId;
          if (!panes) return null;
          return _paneAt(panes, term.buffer.active, seg.lo, bufRow) || where.paneId;
        };
        var lookupFor = function (panes) {
          return function (seg) {
            var pane = paneFor(panes, seg);
            return function (path) { return pane === null ? undefined : _knownToExist(machine, pane, path); };
          };
        };
        var read = function (settled) {
          return _rowLinkLines(term.buffer.active, bufRow, null, settled, lookupFor(layout ? layout.fresh() : null));
        };
        var first = read(false);
        // Also collect spaced-path candidates on the current logical line(s) for filesystem resolution.
        if (typeof LinkDetect !== 'undefined' && typeof LinkDetect.spacedPathCandidates === 'function') {
          first.lines.forEach(function (logical) {
            _findLinks(logical.text).forEach(function (m) {
              var cands = LinkDetect.spacedPathCandidates(logical.text, m);
              var pane = paneFor(layout ? layout.fresh() : null, { lo: 0 });
              if (!pane) return;
              cands.forEach(function (c) {
                if (c.text && _knownToExist(machine, pane, c.text) === undefined && first.pending.indexOf(c.text) < 0) {
                  first.pending.push(c.text);
                }
              });
            });
          });
        }
        if (first.pending.length === 0 || (isCurrent && !isCurrent())) {
          return callback(linksOn(first.lines, lineNumber, lookupFor(layout ? layout.fresh() : null)));
        }
        var askPanes = function (panes) {
          // Each pane is asked about its own paths, against its own directory.
          var groups = [];
          _rowLinkLines(term.buffer.active, bufRow, null, false, lookupFor(panes)).parts.forEach(function (part) {
            var pane = paneFor(panes, part.seg);
            var group = groups.filter(function (g) { return g.pane === pane; })[0];
            if (!group && (part.pending.length || first.pending.length)) {
              groups.push(group = { pane: pane, paths: [] });
            }
            if (!group) return;
            part.pending.forEach(function (path) {
              if (group.paths.indexOf(path) < 0) group.paths.push(path);
            });
            first.pending.forEach(function (path) {
              if (group.paths.indexOf(path) < 0) group.paths.push(path);
            });
          });
          return Promise.all(groups.map(function (group) {
            return _checkExists(machine, group.pane, group.paths);
          }));
        };
        var known = layout ? layout.fresh() : null;
        var asked = !layout || known ? askPanes(known) : layout.load().then(askPanes);
        _withinWait(asked).then(function () {
          // xterm asked again meanwhile (the pointer moved, the row was
          // repainted). That request answers for itself; a late answer here
          // would land in its place.
          if (seq !== latest) return;
          // Read the screen again: it may have changed while the machine answered.
          var currentLookup = lookupFor(layout ? layout.fresh() : null);
          callback(linksOn(read(true).lines, lineNumber, currentLookup));
        });
      },
    });
    return {
      dispose: function () {
        _underlineRows(term, []);
        if (scrollSub && scrollSub.dispose) scrollSub.dispose();
        if (el && el.removeEventListener) el.removeEventListener('mouseleave', onMouseLeave);
        if (registration && registration.dispose) registration.dispose();
      },
    };

    // xterm's links for one row, from the logical lines of its segments, or
    // undefined without any.
    function linksOn(lines, lineNumber, lookupSeg) {
      var all = [];
      lines.forEach(function (logical) {
        all = all.concat(linksOf(logical, lineNumber, lookupSeg));
      });
      return all.length > 0 ? all : undefined;
    }

    function linksOf(logical, lineNumber, lookupSeg) {
      var found = _findLinks(logical.text);
      if (typeof LinkDetect !== 'undefined' && typeof LinkDetect.spacedPathCandidates === 'function' && lookupSeg) {
        var check = lookupSeg({ lo: 0 });
        found = found.map(function (m) {
          var cands = LinkDetect.spacedPathCandidates(logical.text, m);
          for (var ci = cands.length - 1; ci >= 0; ci--) {
            if (check(cands[ci].text) === true) {
              var extended = Object.assign({}, m, { text: cands[ci].text, endCol: cands[ci].end });
              if (extended.end !== undefined) extended.end = cands[ci].end;
              return extended;
            }
          }
          return m;
        });
      }
      if (found.length === 0) return [];

      if (window._FP_DEBUG) {
        console.log('[FP] line', lineNumber, 'text=', JSON.stringify(logical.text), 'matches=', found);
      }

      var links = [];
      found.forEach(function (f) {
        var activate = function () {
          // Keep window.open inside the original user gesture so browsers
          // do not block ordinary web links as async popups.
          if (f.kind === 'web') { _activateLink(f, paneId); return; }
          if (isCurrent && !isCurrent()) {
            if (window._showToast) window._showToast('终端来源尚未确认，请连接后重试');
            return;
          }
          // The pane the link starts in: a relative path means what it means there.
          var first = _logicalStrOffsetToTermPos(logical.rows, f.startCol);
          actOnPane(first.x - 1, first.y - 1, function (pane, src) {
            _activateLink(f, pane, src);
          });
        };
        var pieces = _rowRanges(logical.rows, f);
        if (!pieces) {
          var start = _logicalStrOffsetToTermPos(logical.rows, f.startCol);
          // xterm link ranges are INCLUSIVE, so map the LAST cell (endCol-1),
          // not the exclusive end. Mapping endCol directly lands on the next
          // row when the span ends exactly at a wrap boundary (over-underline).
          var end = _logicalStrOffsetToTermPos(logical.rows, f.endCol - 1);
          links.push({
            range: { start: start, end: { y: end.y,
              x: end.y === start.y ? Math.max(end.x, start.x) : end.x } },
            text: f.text,
            activate: activate,
          });
          return;
        }
        // One link per row, all opening the same target; under the pointer
        // xterm underlines its own row, the others are drawn here.
        pieces.forEach(function (range, i) {
          var others = pieces.filter(function (_, j) { return j !== i; });
          links.push({
            range: range,
            text: f.text,
            activate: activate,
            hover: function () { _underlineRows(term, others); },
            leave: function () { _underlineRows(term, []); },
          });
        });
      });
      links = links.filter(function (link) {
        return link.range.start.y <= lineNumber && link.range.end.y >= lineNumber;
      });

      if (window._FP_DEBUG && links.length > 0) {
        console.log('[FP] returning links for line', lineNumber, links.map(function(l) {
          return { text: l.text, range: l.range };
        }));
      }

      return links.length > 0 ? links : undefined;
    }
  }

  // --- Open File ---

  function _workingRawUrl(machine, info) {
    var tokenQs = typeof Auth !== 'undefined' ? Auth.wsTokenParam() : '';
    var revision = info.mtimeMs != null ? String(Math.round(info.mtimeMs)) : '';
    return machine + '/api/files/raw?path=' + encodeURIComponent(info.absPath)
      + (tokenQs ? '&' + tokenQs : '')
      + (revision ? '&v=' + encodeURIComponent(revision) : '');
  }

  function _loadWorkingContent(machine, absPath, headers) {
    return fetch(machine + '/api/files/content?path=' + encodeURIComponent(absPath), {
      headers: headers, cache: 'no-store',
    })
      .then(function (r) { return r.json(); })
      .then(function (cr) {
        if (!cr.success) throw new Error(cr.error || '加载文件失败');
        return cr.data;
      });
  }

  function _loadWorkingRawText(rawUrl, headers, language) {
    return fetch(rawUrl, {
      headers: headers, cache: 'no-store',
    })
      .then(function (r) {
        if (!r.ok) {
          var readErr = typeof r.json === 'function' ? r.json().catch(function () { return null; }) : Promise.resolve(null);
          return readErr.then(function (body) {
            throw new Error((body && body.error) || ('加载文件失败（HTTP ' + r.status + '）'));
          });
        }
        return r.text().then(function (content) {
          return { content: content, language: language || null };
        });
      });
  }

  /** A file of a kind that only reads from disk, shown as some other version. */
  function _renderUnavailable(body, message, rawUrl, filename) {
    body.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'fp-error';
    var text = document.createElement('div');
    text.textContent = message;
    wrap.appendChild(text);
    if (rawUrl) {
      var download = document.createElement('button');
      download.className = 'fp-error-download';
      download.type = 'button';
      download.textContent = '下载这个版本';
      download.addEventListener('click', function () {
        _blobDownload(rawUrl + '&download=1', filename).catch(function (err) {
          _notifyFailure('下载失败：' + err.message);
        });
      });
      wrap.appendChild(download);
    }
    body.appendChild(wrap);
  }

  /**
   * The renderers, given where the file's bytes and text come from. `source.name` is
   * its path, which decides how it is shown and what its links are relative to.
   * Resolves false when the request is no longer current.
   *
   * options: isCurrent, paneId, targetLine, htmlSource, gitGutter, onContent, and
   * readOnly, which renders nothing that writes: no TODO board, no task toggles.
   * `source.versioned` is a version other than the file on disk, which SQLite files
   * and archives cannot be shown as: they are read in place.
   */
  function _renderFileBody(body, info, source, options) {
    var name = source.name || info.absPath;
    var filename = name.split('/').pop();
    var isCurrent = options.isCurrent || function () { return true; };
    if (info.isImage) {
      _renderImage(body, source.rawUrl, filename);
      return Promise.resolve();
    }
    if (info.isVideo) {
      _renderVideo(body, source.rawUrl, filename);
      return Promise.resolve();
    }
    if (info.isPdf) return _renderPdf(body, source.rawUrl, filename);
    if (info.isXlsx) return _renderXlsx(body, source.rawUrl, filename, isCurrent);
    if ((info.isArchive || info.isSqlite) && source.versioned) {
      _renderUnavailable(body, (info.isSqlite ? 'SQLite 数据库' : '压缩包') + '只能按磁盘上的文件预览。', source.rawUrl, filename);
      return Promise.resolve();
    }
    if (info.isArchive) return _renderArchive(body, info);
    if (info.isSqlite) {
      // The sqlite plugin's view; without it, the file is only offered for download.
      if (window.Blocks && window.Blocks.renderSqlite) return window.Blocks.renderSqlite(body, info);
      _renderUnavailable(body, 'SQLite 预览没有启用。', source.rawUrl, filename);
      return Promise.resolve();
    }
    var htmlFile = !!(info.isHtml || info.language === 'html' || /\.html?$/i.test(filename));
    if (htmlFile && !source.versioned && typeof source.createHtmlPreviewSite === 'function') {
      return Promise.resolve(source.createHtmlPreviewSite()).then(function (previewSite) {
        if (!isCurrent()) return false;
        if (previewSite && previewSite.url) {
          if (options.onPreviewSite) options.onPreviewSite(previewSite);
          if (options.htmlSource) {
            return source.loadContent().then(function (data) {
              if (!isCurrent()) return false;
              if (options.onContent) options.onContent(data.content);
              _renderHtml(body, data.content, options.targetLine, true, {
                previewSite: previewSite,
                loadSource: source.loadContent,
                onContent: options.onContent,
              });
              return true;
            });
          }
          _renderHtml(body, null, options.targetLine, false, {
            previewSite: previewSite,
            loadSource: source.loadContent,
            onContent: options.onContent,
          });
          return true;
        }
        return source.loadContent().then(function (data) {
          if (!isCurrent()) return false;
          if (options.onContent) options.onContent(data.content);
          _renderHtml(body, data.content, options.targetLine, options.htmlSource);
          return true;
        });
      });
    }
    return source.loadContent().then(function (data) {
      if (!isCurrent()) return false;
      if (options.onContent) options.onContent(data.content);
      var html = !!(info.isHtml || info.language === 'html' || /\.html?$/i.test(filename));
      var isDiff = /\.(diff|patch)$/i.test(filename);
      var needsPaging = info.isMarkdown ? _needsMarkdownPaging(data.content) : _needsTextPaging(data.content);
      if (!html && !isDiff && needsPaging) {
        _renderCode(body, data.content, data.language, options.targetLine, true);
        return true;
      }
      // Notebooks, patches and TODO.md boards have their own blocks.
      var block = (!info.isMarkdown || !_needsTextPaging(data.content))
        && window.Blocks && window.Blocks.rendererFor(name, options.readOnly);
      if (block) return block(body, data.content, info, {
        isCurrent: isCurrent, readOnly: options.readOnly,
        renderText: function () { _renderCode(body, data.content, data.language, options.targetLine, true); return true; },
      });
      if (info.isMarkdown) {
        return _renderMarkdown(body, data.content, name, options.paneId, options.readOnly, isCurrent, options.file, options.hostBody);
      }
      if (html) {
        _renderHtml(body, data.content, options.targetLine, options.htmlSource);
      } else if (_isCsvPath(name)) {
        _renderCsv(body, data.content, name);
      } else {
        _renderCode(body, data.content, data.language, options.targetLine);
        // Git changes in the gutter, like an editor.
        if (options.gitGutter && !body.querySelector('.fp-code-pages') && window.Blocks && window.Blocks.decorateGitGutter) window.Blocks.decorateGitGutter(body, info.absPath);
      }
      return true;
    });
  }

  /**
   * The same renderers in a page of its own, outside the modal: the Git block shows a
   * file as one version or another has it. Read only. `source` is either
   * { path } for the file on disk, or { info, name, rawUrl, content, language,
   * versioned } for anything else; `machine` is the server's URL prefix.
   */
  function renderInto(container, source) {
    _disposePreview(container);
    var token = {};
    container.__fpRender = token;
    var isCurrent = function () { return container.__fpRender === token; };
    container.classList.add('fp-embedded');
    var body = document.createElement('div');
    body.className = 'fp-embedded-body';
    body.innerHTML = '<div class="fp-loading" role="status">正在读取…</div>';
    container.replaceChildren(body);
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var machine = source.machine != null ? source.machine : _machine();
    var described = source.info ? Promise.resolve(source) : fetch(machine + '/api/files/info?path=' + encodeURIComponent(source.path), {
      headers: headers, cache: 'no-store',
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res.success) throw new Error(res.error || '无法读取文件');
        if (res.data.isDirectory) throw new Error('这是一个目录');
        var rawUrl = _workingRawUrl(machine, res.data);
        var filename = res.data.absPath.split('/').pop();
        var isHtml = !!(res.data.isHtml || res.data.language === 'html' || /\.html?$/i.test(filename));
        var resolvedServerId = source.serverId || _serverIdFromMachine(machine) || _activeServerId(source);
        return {
          info: res.data,
          name: res.data.absPath,
          rawUrl: rawUrl,
          createHtmlPreviewSite: isHtml ? function () {
            return _createHtmlPreviewSite(res.data.absPath, resolvedServerId, headers);
          } : null,
          loadContent: function () {
            return isHtml
              ? _loadWorkingRawText(rawUrl, headers, res.data.language || 'html')
              : _loadWorkingContent(machine, res.data.absPath, headers);
          },
        };
      });
    return described.then(function (described) {
      if (!isCurrent()) return false;
      var loadContent = described.loadContent || function () {
        return Promise.resolve({ content: described.content, language: described.language || described.info.language });
      };
      return _renderFileBody(body, described.info, {
        name: described.name,
        rawUrl: described.rawUrl,
        createHtmlPreviewSite: described.createHtmlPreviewSite || null,
        loadContent: loadContent,
        versioned: !!described.versioned,
      }, { isCurrent: isCurrent, readOnly: true });
    }).then(function (rendered) {
      return rendered !== false && isCurrent();
    }).catch(function (err) {
      if (isCurrent()) _showError(body, err.message);
      return false;
    });
  }

  function _renderResolvedPreview(body, info, targetLine, options) {
    options = options || {};
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var requestId = options.requestId == null ? _previewGeneration : options.requestId;
    var expectedFile = options.expectedFile || null;
    var expectedPath = options.expectedPath || null;
    var renderedBody = document.createElement('div');
    var current;

    function isCurrent() {
      return _isPreviewRequestCurrent(requestId, body, expectedFile, expectedPath);
    }

    function commit(next, mode) {
      if (!isCurrent()) return false;
      next.noticeSnapshot = options.noticeSnapshot;
      var scroll = options.reuseCurrent ? _capturePreviewScroll(body) : null;
      var dirFocus = (options.reuseCurrent && mode === 'dir') ? _captureDirectoryFocus(body) : null;
      _replacePreviewBody(body, renderedBody);
      if (options.reuseCurrent && expectedFile) Object.assign(expectedFile, next);
      else _currentFile = next;
      _previewReady = true;
      _applyMode(mode);
      _setPreviewTitle(next.absPath);
      if (scroll) _restorePreviewScroll(body, scroll);
      if (dirFocus) _restoreDirectoryFocus(body, dirFocus);
      _decorate(body, next);
      return true;
    }

    if (info.isDirectory) {
      current = {
        absPath: info.absPath,
        isDirectory: true,
        size: info.size,
        mtimeMs: info.mtimeMs,
        dirSignature: null,
      };
      var prevDirSig = (options.reuseCurrent && expectedFile && expectedFile.isDirectory)
        ? expectedFile.dirSignature
        : null;
      return _renderDirectory(renderedBody, info.absPath, {
        navBody: body, requestId: requestId,
        expectedFile: expectedFile, expectedPath: expectedPath,
        force: !!options.force,
        previousSignature: prevDirSig,
      })
        .then(function (data) {
          if (!data || !isCurrent()) return false;
          if (data.unchanged) {
            if (options.reuseCurrent && expectedFile) {
              expectedFile.size = info.size;
              expectedFile.mtimeMs = info.mtimeMs;
              expectedFile.dirSignature = data.dirSignature;
              expectedFile.noticeSnapshot = options.noticeSnapshot;
            }
            return false;
          }
          current.absPath = data.absPath;
          current.dirSignature = data.dirSignature || _dirEntriesSignature(data);
          if (!commit(current, 'dir')) return false;
          _dirContext = data.parent || null;
          _applyMode('dir');
          _setPreviewTitle(data.absPath);
          return true;
        });
    }

    var rawUrl = _workingRawUrl(_machine(), info);
    var filename = info.absPath.split('/').pop();
    var isHtml = !!(info.isHtml || info.language === 'html' || /\.html?$/i.test(filename));

    current = {
      absPath: info.absPath,
      rawUrl: rawUrl,
      filename: filename,
      isText: info.isText,
      isImage: info.isImage,
      isVideo: info.isVideo,
      isPdf: info.isPdf,
      isHtml: isHtml,
      isXlsx: info.isXlsx,
      isMarkdown: info.isMarkdown,
      isArchive: info.isArchive,
      previewUrl: null,
      previewGrantId: null,
      rawContent: null,
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
    var previousHtml = options.reuseCurrent && body.querySelector('.fp-html-wrap');
    var renderPromise = _renderFileBody(renderedBody, info, {
      name: info.absPath,
      rawUrl: rawUrl,
      createHtmlPreviewSite: isHtml ? function () {
        return _createHtmlPreviewSite(info.absPath, _activeServerId(options.source), headers);
      } : null,
      loadContent: function () {
        return isHtml
          ? _loadWorkingRawText(rawUrl, headers, info.language || 'html')
          : _loadWorkingContent(_machine(), info.absPath, headers);
      },
    }, {
      isCurrent: isCurrent,
      paneId: options.paneId,
      targetLine: targetLine,
      htmlSource: targetLine != null || !!(previousHtml && previousHtml.getAttribute('data-source-visible') === 'true'),
      gitGutter: true,
      file: current,
      hostBody: body,
      onContent: function (content) { current.rawContent = content; },
      onPreviewSite: function (site) {
        current.previewUrl = site.url;
        current.previewGrantId = site.grantId;
      },
    });

    return Promise.resolve(renderPromise).then(function (rendered) {
      if (rendered === false || !commit(current, 'file')) {
        _disposePreview(renderedBody);
        return false;
      }
      if (current.isMarkdown && options.markdownFragment) {
        var scrollToLinkedHeading = function () {
          if (!isCurrent()) return;
          if (!_scrollMarkdownHeading(body.querySelector('.fp-md-wrap'), options.markdownFragment)) {
            _notifyFailure('未找到标题：' + options.markdownFragment);
          }
        };
        if (window.requestAnimationFrame) window.requestAnimationFrame(scrollToLinkedHeading);
        else setTimeout(scrollToLinkedHeading, 0);
      } else if (current.isMarkdown && targetLine != null && targetLine > 0) {
        var scrollToLinkedLine = function () {
          if (!isCurrent()) return;
          _scrollMarkdownLine(body.querySelector('.fp-md-wrap'), targetLine);
        };
        if (window.requestAnimationFrame) window.requestAnimationFrame(scrollToLinkedLine);
        else setTimeout(scrollToLinkedLine, 0);
      } else if (!options.reuseCurrent && targetLine != null && targetLine > 1) {
        var scrollToCodeLine = function () {
          if (!isCurrent()) return;
          var codeWrap = body.querySelector('.fp-code-wrap');
          if (codeWrap) _scrollCodeLine(codeWrap, targetLine);
        };
        scrollToCodeLine();
        if (window.requestAnimationFrame) window.requestAnimationFrame(scrollToCodeLine);
      }
      return true;
    });
  }

  /**
   * Lets plugins add to a preview that has just rendered, or rendered again
   * after the file changed. `fn({ modal, body, file, paneId, source })` runs for
   * every file and directory; whatever it adds must be idempotent, and goes
   * between the header and the body (`modal.insertBefore(node, body)`) so a
   * refresh, which replaces the body, keeps it.
   */
  function registerDecorator(fn) {
    if (typeof fn !== 'function') return function () {};
    _decorators.push(fn);
    return function () {
      var at = _decorators.indexOf(fn);
      if (at >= 0) _decorators.splice(at, 1);
    };
  }

  function _decorate(body, file, source) {
    if (!_decorators.length || !body) return;
    var modal = body.closest ? body.closest('.fp-modal') : null;
    if (!modal) return;
    var context = { modal: modal, body: body, file: file,
      paneId: source ? source.paneId : _currentPaneId, source: source || _currentSource };
    _decorators.forEach(function (fn) {
      try { fn(context); } catch (err) { if (window.console) console.error('[file-preview] decorator failed', err); }
    });
  }

  // opts: `true` (legacy keep-dir-context) or { lineRef, keepDirContext, markdownFragment }.
  function openFile(filePath, paneId, opts) {
    var keepDir = opts === true || (opts && opts.keepDirContext);
    var targetLine = (opts && opts !== true && opts.lineRef != null) ? opts.lineRef : null;
    var markdownFragment = (opts && opts !== true && opts.markdownFragment) || null;
    // A path may still carry a :line[:col] suffix (e.g. from a mobile tap); split
    // it off so the server gets a clean path and we still know where to jump.
    if (targetLine == null && typeof LinkDetect !== 'undefined') {
      var parsed = LinkDetect.parseLineRef(filePath);
      filePath = parsed.path;
      targetLine = parsed.lineRef;
    }
    var noticeSnapshot = _previewNotices(filePath);
    var body = _createModal(filePath);
    // _createModal saves the previous dock tab before the new file owns these.
    var source = opts && opts !== true && opts.source || _sourceForPane(paneId);
    _currentPaneId = source.paneId || paneId || null;
    _currentSource = { serverId: source.serverId, paneId: _currentPaneId };
    _currentOpenPath = filePath;
    if (!keepDir) _dirContext = null;
    var requestId = ++_previewGeneration;
    _previewReady = false;
    _currentFile = null;
    var restoring = opts && opts.restoring;
    var infoStatus = 0;
    var confirmedMissing = false;

    // A failed read is still a saved tab. Keep its error view and identity so
    // later saves cannot silently drop it; only a confirmed missing file is pruned.
    function keepFailedPreview() {
      if (!restoring || !_isPreviewRequestCurrent(requestId, body)) return false;
      _currentFile = {
        absPath: filePath, filename: filePath.split('/').pop(),
        rawUrl: _workingRawUrl(_machine(), { absPath: filePath }),
      };
      var retry = document.createElement('button');
      retry.className = 'fp-error-download';
      retry.type = 'button';
      retry.textContent = '重试加载';
      retry.setAttribute('aria-label', '重试加载文件');
      retry.addEventListener('click', function () { _refreshCurrent(true).finally(_syncAutoRefresh); });
      body.querySelector('.fp-error').appendChild(retry);
      return true;
    }

    var qs = '?path=' + encodeURIComponent(filePath);
    if (_currentPaneId) qs += '&paneId=' + encodeURIComponent(_currentPaneId);

    var _authHeaders = typeof Auth !== 'undefined' ? Auth.headers() : {};

    return fetch(_machine() + '/api/files/info' + qs, { headers: _authHeaders, cache: 'no-store' })
      .then(function (r) {
        if (!_isPreviewRequestCurrent(requestId, body)) return null;
        infoStatus = r.status;
        if (r.status === 401) {
          if (!restoring) { close(); return null; }
          return { success: false, error: '登录已失效，请重新登录后重试' };
        }
        return r.json();
      })
      .then(function (res) {
        if (!res) return;
        if (!_isPreviewRequestCurrent(requestId, body)) return false;
        if (!res.success) {
          if (res.error === 'File not found' || res.error === 'Path not found') {
            _showError(body, '无法打开 ' + filePath + '：文件不存在或不在允许预览的目录', null);
            _notifyFailure('无法打开：' + filePath);
            if (infoStatus === 404) {
              confirmedMissing = true;
              return false;
            }
            return keepFailedPreview();
          }
          var errorAbsPath = (res.data && res.data.absPath) ? res.data.absPath : null;
          var errMsg = _errorMessage(res.error);
          _showError(body, errMsg, errorAbsPath);
          _notifyFailure('预览打开失败：' + errMsg);
          return keepFailedPreview();
        }
        return _renderResolvedPreview(body, res.data, targetLine, {
          requestId: requestId,
          paneId: _currentPaneId,
          markdownFragment: markdownFragment,
          noticeSnapshot: noticeSnapshot,
        });
      })
      .then(function (rendered) {
        if (rendered === true) {
          _saveActiveDockTab();
          _syncAutoRefresh();
          return true;
        }
        return confirmedMissing ? false : null;
      })
      .catch(function (err) {
        if (_isPreviewRequestCurrent(requestId, body)) {
          _previewReady = false;
          var catchMsg = _errorMessage(err);
          _showError(body, catchMsg);
          _notifyFailure('预览打开失败：' + catchMsg);
          return keepFailedPreview() ? true : null;
        }
        return null;
      });
  }

  function _applyMode(mode) {
    if (!_overlay) return;
    _overlay.classList.toggle('fp-mode-dir', mode === 'dir');
    _overlay.classList.toggle('fp-has-back', !!_dirContext);
  }

  // --- Directory browser ---

  function _fmtSize(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function _fmtMtime(ms) {
    if (!ms) return '';
    var diff = Date.now() - ms;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 7 * 86400000) return Math.floor(diff / 86400000) + ' 天前';
    var d = new Date(ms);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function _iconFor(entry) {
    var paths = entry.type === 'dir' || entry.targetType === 'dir'
      ? '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z"/>'
      : (entry.type === 'symlink' && entry.targetType === 'broken'
        ? '<path d="m12 3 10 18H2z"/><path d="M12 9v5m0 3h.01"/>'
        : '<path d="M14 3H5v18h14V8z"/><path d="M14 3v5h5m-11 5h8m-8 4h6"/>');
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
      + ' stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }

  function _navDir(body, dirPath) {
    // A directory reached from a docked preview is a new modal preview too.
    // Never replace the retained tab's directory or reading state in place.
    if (_placement === 'side') return openFile(dirPath, _currentPaneId, { source: _currentSource });
    _stopAutoRefresh();
    var requestId = ++_previewGeneration;
    _previewReady = false;
    _currentFile = {
      absPath: dirPath,
      isDirectory: true,
      size: null,
      mtimeMs: null,
      dirSignature: null,
    };
    var fileAtStart = _currentFile;
    _saveActiveDockTab();
    body.innerHTML = '<div class="fp-loading" role="status">正在读取目录…</div>';
    var renderedBody = document.createElement('div');
    _renderDirectory(renderedBody, dirPath, {
      navBody: body, requestId: requestId, expectedFile: fileAtStart, expectedPath: dirPath,
    })
      .then(function (data) {
        if (!data || !_isPreviewRequestCurrent(requestId, body, fileAtStart, dirPath)) return;
        _replacePreviewBody(body, renderedBody);
        _currentFile.absPath = data.absPath;
        _currentFile.dirSignature = data.dirSignature || _dirEntriesSignature(data);
        _dirContext = data.parent || null;
        _previewReady = true;
        _applyMode('dir');
        _setPreviewTitle(data.absPath);
        _saveActiveDockTab();
        _syncAutoRefresh();
      })
      .catch(function (err) {
        if (!_isPreviewRequestCurrent(requestId, body, fileAtStart, dirPath)) return;
        _showError(body, err.message, dirPath);
      });
  }

  function _formatBytes(n) {
    if (n == null || isNaN(n)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  }

  function _buildArchiveTree(entries) {
    var root = { children: {}, isDir: true };
    entries.forEach(function (entry) {
      var parts = String(entry.name).split('/').filter(Boolean);
      var node = root;
      parts.forEach(function (part, i) {
        node.children[part] = node.children[part] || { children: {} };
        node = node.children[part];
        if (i === parts.length - 1) {
          node.isDir = !!entry.isDir;
          node.size = entry.size || 0;
          node.mtime = entry.mtime || 0;
        } else {
          node.isDir = true;
        }
      });
    });
    return root;
  }

  function _renderArchiveTree(node, container, depth) {
    var names = Object.keys(node.children).sort(function (a, b) {
      var ad = node.children[a].isDir ? 0 : 1;
      var bd = node.children[b].isDir ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
    names.forEach(function (name) {
      var child = node.children[name];
      var row = document.createElement('div');
      row.className = 'fp-dir-row fp-arch-row' + (child.isDir ? ' fp-arch-dir' : '');
      row.style.paddingLeft = (8 + depth * 16) + 'px';
      var icon = _iconFor({ type: child.isDir ? 'dir' : 'file' });
      row.innerHTML = '<span class="fp-dir-icon">' + icon + '</span>'
        + '<span class="fp-dir-name">' + _escapeHtml(name) + '</span>'
        + '<span class="fp-dir-size">' + (child.isDir ? '' : _escapeHtml(_formatBytes(child.size))) + '</span>';
      container.appendChild(row);
      if (child.isDir) {
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-expanded', 'true');
        var sub = document.createElement('div');
        sub.className = 'fp-arch-sub';
        container.appendChild(sub);
        _renderArchiveTree(child, sub, depth + 1);
        var toggleDir = function () {
          sub.hidden = !sub.hidden;
          row.classList.toggle('fp-arch-collapsed', sub.hidden);
          row.setAttribute('aria-expanded', sub.hidden ? 'false' : 'true');
        };
        row.addEventListener('click', toggleDir);
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleDir();
          }
        });
      }
    });
  }

  function _renderArchive(body, info) {
    body.innerHTML = '<div class="fp-loading" role="status">正在读取压缩包…</div>';
    var headers = typeof Auth !== 'undefined' ? Auth.headers() : {};
    return fetch(_machine() + '/api/files/archive?path=' + encodeURIComponent(info.absPath), {
      headers: headers, cache: 'no-store',
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res.success) throw new Error(res.error || '压缩包解析失败');
        var data = res.data;
        var wrap = document.createElement('div');
        wrap.className = 'fp-arch-wrap';

        var head = document.createElement('div');
        head.className = 'fp-arch-head';
        head.innerHTML = '<span class="fp-arch-type">' + _escapeHtml(data.archiveType) + '</span>'
          + '<span class="fp-arch-count">' + data.totalCount + ' 项</span>'
          + (data.truncated ? '<span class="fp-arch-trunc">已截断</span>' : '');
        wrap.appendChild(head);

        var list = document.createElement('div');
        list.className = 'fp-dir-list fp-arch-list';
        var tree = _buildArchiveTree(data.entries);
        _renderArchiveTree(tree, list, 0);
        wrap.appendChild(list);

        body.innerHTML = '';
        body.appendChild(wrap);
        return true;
      });
  }

  function _dirEntriesSignature(data) {
    if (!data) return '';
    var entries = Array.isArray(data.entries) ? data.entries : [];
    var parts = [
      String(data.absPath || ''),
      String(data.parent || ''),
      data.truncated ? '1' : '0',
      String(data.totalCount != null ? data.totalCount : entries.length),
    ];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i] || {};
      parts.push(
        String(e.name || '') + '\u0001'
        + String(e.type || '') + '\u0001'
        + String(e.targetType || '') + '\u0001'
        + String(e.size != null ? e.size : '') + '\u0001'
        + String(e.mtime != null ? e.mtime : '') + '\u0001'
        + (e.isHidden ? '1' : '0') + (e.unreadable ? '1' : '0')
      );
    }
    return parts.join('\u0000');
  }

  function _captureDirectoryFocus(body) {
    if (!body) return null;
    var active = document.activeElement;
    if (!active || !body.contains(active)) return null;
    var row = active.closest ? active.closest('.fp-dir-row[data-fp-dir-path]') : null;
    if (row && body.contains(row)) {
      return { kind: 'row', path: row.getAttribute('data-fp-dir-path') };
    }
    var crumb = active.closest ? active.closest('.fp-dir-crumb-seg[data-fp-dir-path]') : null;
    if (crumb && body.contains(crumb)) {
      return { kind: 'crumb', path: crumb.getAttribute('data-fp-dir-path') };
    }
    return null;
  }

  function _restoreDirectoryFocus(body, focusState) {
    if (!body || !focusState || !focusState.path || !body.isConnected) return;
    var selector = focusState.kind === 'crumb'
      ? '.fp-dir-crumb-seg[data-fp-dir-path]'
      : '.fp-dir-row[data-fp-dir-path]';
    var items = body.querySelectorAll(selector);
    for (var i = 0; i < items.length; i++) {
      if (items[i].getAttribute('data-fp-dir-path') === focusState.path) {
        if (typeof items[i].focus === 'function') {
          try { items[i].focus({ preventScroll: true }); } catch (_) { items[i].focus(); }
        }
        return;
      }
    }
  }

  function _renderDirectory(body, dirPath, options) {
    options = options || {};
    var navBody = options.navBody || body;
    body.innerHTML = '<div class="fp-loading" role="status">正在读取目录…</div>';
    var _authHeaders = typeof Auth !== 'undefined' ? Auth.headers() : {};
    var qs = '?path=' + encodeURIComponent(dirPath);
    if (_currentPaneId) qs += '&paneId=' + encodeURIComponent(_currentPaneId);

    return fetch(_machine() + '/api/files/list' + qs, { headers: _authHeaders, cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) {
          if (options.requestId == null || _isPreviewRequestCurrent(
            options.requestId, navBody, options.expectedFile, options.expectedPath
          )) close();
          return null;
        }
        return r.json();
      })
      .then(function (res) {
        if (!res) return;
        if (!res.success) {
          throw new Error(res.error || '目录加载失败');
        }
        var data = res.data;
        var dirSignature = _dirEntriesSignature(data);
        if (!options.force && options.previousSignature && dirSignature === options.previousSignature
          && navBody && navBody.querySelector('.fp-dir-list')) {
          return {
            unchanged: true,
            absPath: data.absPath,
            parent: data.parent,
            dirSignature: dirSignature,
          };
        }

        var wrap = document.createElement('div');
        wrap.className = 'fp-dir-wrap';

        // Breadcrumb
        var crumb = document.createElement('nav');
        crumb.className = 'fp-dir-crumb';
        crumb.setAttribute('aria-label', '目录路径');
        var segs = data.absPath.split('/').filter(Boolean);
        var rootLink;
        if (segs.length === 0) {
          rootLink = document.createElement('span');
          rootLink.className = 'fp-dir-crumb-seg fp-dir-crumb-current';
          rootLink.setAttribute('aria-current', 'page');
          rootLink.setAttribute('data-fp-dir-path', '/');
          rootLink.textContent = '/';
        } else {
          rootLink = document.createElement('a');
          rootLink.className = 'fp-dir-crumb-seg';
          rootLink.setAttribute('data-fp-dir-path', '/');
          rootLink.textContent = '/';
          rootLink.href = '#';
          rootLink.addEventListener('click', function (e) {
            e.preventDefault();
            _navDir(navBody, '/');
          });
        }
        crumb.appendChild(rootLink);
        var accum = '';
        segs.forEach(function (seg, i) {
          accum += '/' + seg;
          var sep = document.createElement('span');
          sep.className = 'fp-dir-crumb-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '/';
          var el;
          if (i === segs.length - 1) {
            el = document.createElement('span');
            el.className = 'fp-dir-crumb-seg fp-dir-crumb-current';
            el.setAttribute('aria-current', 'page');
            el.textContent = seg;
          } else {
            el = document.createElement('a');
            el.className = 'fp-dir-crumb-seg';
            el.setAttribute('data-fp-dir-path', accum);
            el.textContent = seg;
            el.href = '#';
            var target = accum;
            el.addEventListener('click', function (e) {
              e.preventDefault();
              _navDir(navBody, target);
            });
          }
          crumb.appendChild(sep);
          crumb.appendChild(el);
        });
        wrap.appendChild(crumb);

        // List
        var list = document.createElement('div');
        list.className = 'fp-dir-list';

        if (data.parent) {
          var upRow = document.createElement('div');
          upRow.className = 'fp-dir-row fp-dir-parent';
          upRow.setAttribute('data-fp-dir-path', '..');
          upRow.tabIndex = 0;
          upRow.setAttribute('role', 'button');
          upRow.setAttribute('aria-label', '返回上级目录');
          var upIconSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
            + ' stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            + '<polyline points="14 9 9 4 4 9"/><path d="M20 20h-7a4 4 0 0 1-4-4V4"/></svg>';
          upRow.innerHTML = '<span class="fp-dir-icon" aria-hidden="true">' + upIconSvg + '</span>'
            + '<span class="fp-dir-name"><span class="fp-dir-parent-dots">..</span><span class="fp-dir-parent-label">上级目录</span></span>'
            + '<span class="fp-dir-size"></span>'
            + '<span class="fp-dir-mtime"></span>';
          var parentPath = data.parent;
          upRow.addEventListener('click', function () { _navDir(navBody, parentPath); });
          upRow.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              _navDir(navBody, parentPath);
            }
          });
          list.appendChild(upRow);
        }

        if (data.entries.length === 0) {
          var empty = document.createElement('div');
          empty.className = 'fp-dir-empty';
          empty.textContent = '此目录为空';
          empty.setAttribute('role', 'status');
          list.appendChild(empty);
        }

        data.entries.forEach(function (entry) {
          var row = document.createElement('div');
          row.className = 'fp-dir-row';
          if (entry.isHidden) row.className += ' fp-dir-hidden';
          if (entry.unreadable) row.className += ' fp-dir-unreadable';
          var isDir = entry.type === 'dir' || entry.targetType === 'dir';
          if (isDir) row.className += ' fp-dir-isdir';
          row.tabIndex = entry.unreadable ? -1 : 0;
          row.setAttribute('role', 'button');
          if (entry.unreadable) row.setAttribute('aria-disabled', 'true');

          var fullPath = (data.absPath === '/' ? '' : data.absPath) + '/' + entry.name;
          row.setAttribute('data-fp-dir-path', fullPath);

          var icon = document.createElement('span');
          icon.className = 'fp-dir-icon';
          icon.innerHTML = _iconFor(entry);

          var name = document.createElement('span');
          name.className = 'fp-dir-name';
          var nameText = entry.name;
          if (entry.type === 'symlink') {
            var suffix = entry.targetType === 'broken'
              ? ' → (失效)'
              : ' → ' + (entry.targetType === 'dir' ? '目录' : '文件');
            nameText += suffix;
          }
          name.textContent = nameText;
          name.title = fullPath;

          var size = document.createElement('span');
          size.className = 'fp-dir-size';
          size.textContent = isDir ? '' : _fmtSize(entry.size);

          var mtime = document.createElement('span');
          mtime.className = 'fp-dir-mtime';
          mtime.textContent = _fmtMtime(entry.mtime);

          row.appendChild(icon);
          row.appendChild(name);
          row.appendChild(size);
          row.appendChild(mtime);

          var activate = function () {
            if (entry.unreadable) return;
            if (isDir) {
              _navDir(navBody, fullPath);
            } else {
              // Remember the parent dir so the back button returns here
              _dirContext = data.absPath;
              openFile(fullPath, _currentPaneId, { keepDirContext: true, source: _currentSource });
            }
          };
          row.addEventListener('click', activate);
          row.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              activate();
            }
          });

          list.appendChild(row);
        });

        wrap.addEventListener('keydown', function (e) {
          var tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) {
            return;
          }
          if (e.key === 'Backspace' && data.parent) {
            e.preventDefault();
            e.stopPropagation();
            _navDir(navBody, data.parent);
            return;
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
            var rows = Array.prototype.slice.call(list.querySelectorAll('.fp-dir-row:not(.fp-dir-unreadable)'));
            if (!rows.length) return;
            var cur = rows.indexOf(document.activeElement);
            var next = 0;
            if (e.key === 'ArrowDown') next = cur < 0 ? 0 : Math.min(rows.length - 1, cur + 1);
            else if (e.key === 'ArrowUp') next = cur < 0 ? rows.length - 1 : Math.max(0, cur - 1);
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = rows.length - 1;
            e.preventDefault();
            e.stopPropagation();
            rows[next].focus();
          }
        });

        wrap.appendChild(list);

        if (data.truncated) {
          var warn = document.createElement('div');
          warn.className = 'fp-dir-truncated';
          warn.textContent = '仅显示前 ' + data.entries.length + ' 项（共 ' + data.totalCount + ' 项）';
          wrap.appendChild(warn);
        }

        body.innerHTML = '';
        body.appendChild(wrap);
        data.dirSignature = dirSignature;
        return data;
      })
      ;
  }

  // Convert a terminal (bufRow, termCol) position to a string offset in
  // the merged logical line. Walks cells to skip wide-char placeholders.
  function _termPosToLogicalStrOffset(logical, bufRow, termCol) {
    for (var i = 0; i < logical.rows.length; i++) {
      var r = logical.rows[i];
      if (r.row !== bufRow) continue;
      // Walk cells on this row up to termCol, counting characters
      var col = 0;
      var chars = 0;
      var lineLen = r.line.length;
      var cellStart = r.cellStart || 0;
      if (termCol < cellStart || (r.cellEnd != null && termCol >= r.cellEnd)) return -1;
      col = cellStart;
      while (col < termCol && col < lineLen) {
        var cell = r.line.getCell(col);
        var glyph = cell && typeof cell.getChars === 'function' ? cell.getChars() : '';
        col += cell ? (cell.getWidth() || 1) : 1;
        chars += glyph.length || 1;
      }
      // Past what this row contributes (its trailing blanks, a box edge left
      // out of the text): that is no position in the row that follows.
      if (i < logical.rows.length - 1 && chars >= r.strLen) return -1;
      return r.strStart + chars;
    }
    return -1;
  }

  function _hitIn(logical, bufRow, col) {
    var strOffset = _termPosToLogicalStrOffset(logical, bufRow, col);
    if (strOffset < 0) return null;
    var links = _findLinks(logical.text);
    for (var i = 0; i < links.length; i++) {
      if (strOffset >= links[i].startCol && strOffset < links[i].endCol) return links[i];
    }
    return null;
  }

  // Check if a position falls on a link. Returns the full match object
  // { kind, text, href, lineRef, ... } (dispatch via activateHit) or null.
  // For mobile: pass term + viewportRow to enable wrapped line detection.
  function hitTest(lineText, col, term, viewportRow) {
    if (term && viewportRow !== undefined) {
      var buffer = term.buffer.active;
      var bufRow = buffer.viewportY + viewportRow;
      var tapped = buffer.getLine(bufRow);
      // The pane or box under the finger; a border is no link.
      var seg = tapped ? _segmentAt(tapped, col) : null;
      if (!seg) return null;
      var sure = _linkLine(buffer, bufRow, null, false, seg);
      var hit = _hitIn(sure.logical, bufRow, col);
      if (sure.pending.length === 0) return hit;
      // A path that joins the rows if it exists. Nothing can be asked from
      // inside a tap, so it goes out unconfirmed (_activateUnverified).
      var hoped = _hitIn(_linkLine(buffer, bufRow, function (path) {
        return sure.pending.indexOf(path) >= 0 ? true : undefined;
      }, true, seg).logical, bufRow, col);
      if (!hoped || (hit && hit.text === hoped.text) || sure.pending.indexOf(hoped.text) < 0) return hit;
      hoped.unverified = true;
      hoped.fallback = hit;
      // What the seam's looks alone say, for a machine that cannot answer.
      var looks = _hitIn(_linkLine(buffer, bufRow, null, true, seg).logical, bufRow, col);
      hoped.strong = !!looks && looks.text === hoped.text;
      return hoped;
    }
    // Fallback: single-line hit test
    var simpleLinks = _findLinks(lineText);
    for (var j = 0; j < simpleLinks.length; j++) {
      if (col >= simpleLinks[j].startCol && col < simpleLinks[j].endCol) {
        return simpleLinks[j];
      }
    }
    return null;
  }

  if (typeof document !== 'undefined') {
    window.addEventListener('terminal-context-changed', function (event) {
      var context = event.detail;
      if (context && context.onTerminal && context.serverId && context.windowId) {
        switchDockContext(context.serverId, context.windowId, context.instanceId);
      }
    });
    document.addEventListener('visibilitychange', _syncAutoRefresh);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        if (_bgCacheTrimTimer == null && _dockCache.size > 0) {
          var ttl = _dockCacheLimits().ttlMs;
          if (ttl > 0) {
            _bgCacheTrimTimer = window.setTimeout(function () {
              _bgCacheTrimTimer = null;
              if (document.visibilityState === 'hidden') _clearDockCache();
            }, ttl);
          }
        }
        return;
      }
      if (_bgCacheTrimTimer != null) {
        window.clearTimeout(_bgCacheTrimTimer);
        _bgCacheTrimTimer = null;
      }
      _drainDocumentArrivals().catch(function () {});
      var active = _dockTabs.find(function (tab) { return tab.id === _activeDockTabId; });
      if (document.visibilityState === 'visible' && !_dockHidden && _placement === 'side' && active && active.unread) _activateDockTab(active.id);
    });
    document.addEventListener('tmux-theme-change', _refreshMermaidTheme);
    document.addEventListener('tmux-theme-change', _refreshMarkdownColorScheme);
    ['tmux-theme-change', 'tmux-transparency-change', 'tmux-glass-change', 'tmux-wallpaper-change', 'anymux-appearance-change'].forEach(function (event) {
      document.addEventListener(event, _refreshPresentationTheme);
    });
    window.addEventListener('resize', function () {
      if (_overlay) _setPreviewTitle((_currentFile && _currentFile.absPath) || _currentOpenPath || '/');
    });
  }

  function applyServerWindow(serverId, instanceId, windowId, winState) {
    var targetContext = _makeDockContextKey(serverId, windowId, instanceId);
    if (!targetContext) return;
    if (targetContext !== _dockContextKey) {
      _evictParkedDock(targetContext);
      return;
    }
    if (_restorePromise && _restoreContextKey === targetContext) {
      _restorePromise.then(function () { applyServerWindow(serverId, instanceId, windowId, winState); });
      return;
    }
    var prevRemote = _applyingRemote;
    _applyingRemote = true;
    try {
      _dockRestoreDeferred = false;
      var fileItems = winState && Array.isArray(winState.items)
        ? winState.items.filter(function (item) { return item && item.type === 'file'; })
        : [];
      var wantedByPath = {};
      fileItems.forEach(function (item) { wantedByPath[item.path] = item; });

      for (var i = _dockTabs.length - 1; i >= 0; i--) {
        if (!_dockTabs[i].block && !wantedByPath[_dockTabs[i].path]) {
          _removeDockTab(i);
        }
      }

      fileItems.forEach(function (item) {
        var existing = _findFileTab(item.path);
        if (existing) {
          if (item.paneId && existing.paneId !== item.paneId) {
            existing.paneId = item.paneId;
            existing.source = { serverId: serverId, paneId: item.paneId };
            if (existing.id === _activeDockTabId) {
              _currentPaneId = item.paneId;
              _currentSource = existing.source;
            }
            if (!existing.deferred && existing.currentFile) {
              _decorate(existing.modal.querySelector('.fp-body'), existing.currentFile, existing.source);
            }
          }
          if (item.fragment) existing.fragment = item.fragment;
          existing.unread = item.unread === true;
          existing.automatic = item.automatic === true;
        } else if (_canDockRight()) {
          _dockTabs.push(_createDeferredFileTab({
            path: item.path,
            paneId: item.paneId || null,
            source: { serverId: serverId, paneId: item.paneId || null },
            unread: item.unread === true,
            automatic: item.automatic === true,
            fragment: item.fragment || null,
          }, targetContext));
        }
      });

      _savedTabOrder = winState && Array.isArray(winState.order) ? winState.order.slice() : null;
      _applySavedTabOrder();

      if (_dockTabs.length === 0) {
        _destroyDock(true);
        return;
      }

      var handledActivation = false;
      var activeKey = winState && typeof winState.activeKey === 'string' ? winState.activeKey : null;
      if (activeKey && activeKey.indexOf('file:') === 0) {
        var targetTab = _findFileTab(activeKey.slice(5));
        if (targetTab) {
          handledActivation = true;
          if (_dockHidden) {
            _activeDockTabId = targetTab.id;
            _syncRestoreButton();
          } else if (!_dockOverlay || !_dockOverlay.isConnected || _placement !== 'side' || _overlay !== _dockOverlay) {
            _activeDockTabId = targetTab.id;
            _showDock(true);
          } else {
            _activateDockTab(targetTab.id);
          }
        }
      } else if (activeKey && activeKey.indexOf('block:') === 0) {
        var blockPersistKey = activeKey.slice(6);
        var blockTarget = _dockTabs.find(function (t) { return t.block && t.block.persistKey === blockPersistKey; }) || null;
        if (blockTarget) {
          handledActivation = true;
          _pendingBlockKey = null;
          if (_dockHidden) {
            _activeDockTabId = blockTarget.id;
            _syncRestoreButton();
          } else if (!_dockOverlay || !_dockOverlay.isConnected || _placement !== 'side' || _overlay !== _dockOverlay) {
            _activeDockTabId = blockTarget.id;
            _showDock(true);
          } else {
            _activateDockTab(blockTarget.id);
          }
        } else {
          _pendingBlockKey = blockPersistKey;
        }
      }

      if (!handledActivation) {
        if (_dockOverlay && _dockOverlay.isConnected && _placement === 'side' && _overlay === _dockOverlay) _renderDockTabs();
        else if (!_dockHidden && _canDockRight()) _showDock(true);
      } else if (_dockOverlay && _dockOverlay.isConnected) {
        _renderDockTabs();
      }
      _syncRestoreButton();
      _persistDockState();
    } finally {
      _applyingRemote = prevRemote;
    }
  }

  function reloadLocalDock() {
    if (!_dockContextKey) return;
    var parts = _dockContextKey.split('\u0000');
    var saved = _loadDockState(_dockContextKey);
    applyServerWindow(parts[0], parts[1], parts[2], saved ? {
      order: saved.order || [],
      activeKey: saved.activeBlock ? 'block:' + saved.activeBlock : (saved.activePath ? 'file:' + saved.activePath : null),
      items: saved.tabs.map(function (t) {
        return { type: 'file', path: t.path, paneId: t.paneId, unread: t.unread, automatic: t.automatic, fragment: t.fragment };
      }),
    } : null);
  }

  function forgetServer(serverId) {
    if (!serverId) return;
    Object.keys(_queuedDockDocuments).forEach(function (ctx) {
      if (ctx.split('\u0000')[0] === serverId) delete _queuedDockDocuments[ctx];
    });
    Array.from(_dockCache.keys()).forEach(function (ctx) {
      if (ctx.split('\u0000')[0] === serverId) _evictParkedDock(ctx);
    });
    if (_dockContextKey && _dockContextKey.split('\u0000')[0] === serverId) {
      var prevSuspended = _persistenceSuspended;
      var prevSkip = _skipParkNextSwitch;
      _persistenceSuspended = true;
      _skipParkNextSwitch = true;
      try {
        switchDockContext(null, null);
      } finally {
        _skipParkNextSwitch = prevSkip;
        _persistenceSuspended = prevSuspended;
      }
    }
    _clearPrefsForServer(serverId);
    try {
      var storage = window.localStorage;
      for (var i = storage.length - 1; i >= 0; i--) {
        var key = storage.key(i);
        if (!key) continue;
        var prefix = key.indexOf(DOCK_STATE_PREFIX) === 0 ? DOCK_STATE_PREFIX
          : key.indexOf(VIEW_DOCK_STATE_PREFIX) === 0 ? VIEW_DOCK_STATE_PREFIX : null;
        if (!prefix) continue;
        try {
          if (decodeURIComponent(key.slice(prefix.length)).split('\u0000')[0] === serverId) {
            storage.removeItem(key);
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  function toggleDock() {
    if (_dockOverlay && _dockOverlay.isConnected && !_dockHidden) {
      _hideDock();
      return false;
    }
    if (_dockTabs.length > 0 && _canDockRight()) {
      _showDock();
      return true;
    }
    return false;
  }

  return {
    registerLinkProvider: registerLinkProvider, openFile: openFile, openDocked: openDocked, queueDocked: queueDocked,
    registerDecorator: registerDecorator,
    renderInto: renderInto, disposeRendered: _disposePreview,
    openFromBuffer: openFromBuffer, close: close, closeModal: closeModal, closeDocked: closeDocked, toggleDock: toggleDock,
    restoreDocked: restoreDocked, switchDockContext: switchDockContext, hitTest: hitTest,
    switchViewContext: switchViewContext,
    reconcileWorkspace: reconcileWorkspace,
    forgetWindow: forgetWindow,
    forgetServer: forgetServer,
    applyServerWindow: applyServerWindow,
    reloadLocalDock: reloadLocalDock,
    activateHit: _activateLink,
    // Lets BlockHost put tool blocks in this dock's tab strip.
    blockDock: {
      available: _canDockRight,
      ready: function () { return _restoreContextKey === _dockContextKey && _restorePromise || Promise.resolve(); },
      sync: _syncBlockTabs,
      activate: _activateBlockTab,
      hide: function () {
        _hideDock();
        if (_dockRestoreButton) _dockRestoreButton.focus();
      },
      onChange: function (listener) { _blockListener = listener; },
      context: function () { return _dockContextKey; },
      onWindowChange: function (listener) { _blockWindowListener = listener; },
      onWindowsGone: function (listener) { _blockWindowsGoneListener = listener; },
      onReorder: function (listener) { _blockOrderListener = listener; },
    },
    // Test seam (no DOM): exercised by test/file-preview-links.test.js.
    _test: {
      getLogicalLine: _getLogicalLine,
      linkLine: _linkLine,
      looseSeam: _looseSeam,
      hyperlinkRows: _hyperlinkRows,
      rowLinkLines: _rowLinkLines,
      segments: _segmentsOf,
      paneAt: _paneAt,
      rowRanges: _rowRanges,
      hitTest: hitTest,
      knownToExist: _knownToExist,
      checkExists: _checkExists,
      strOffsetToTermPos: _logicalStrOffsetToTermPos,
      findLinks: _findLinks,
      resolvePaneForAction: _resolvePaneForAction,
      tabKind: _tabKind,
      refreshCurrent: _refreshCurrent,
      syncAutoRefresh: _syncAutoRefresh,
      hasAutoRefreshTimer: function () { return _autoRefreshTimer != null; },
      autoRefreshMs: AUTO_REFRESH_MS,
      prepareMermaid: _prepareMermaid,
      installMermaidInteractions: _installMermaidInteractions,
      disposeMermaid: _disposeMermaid,
      mermaidThemeConfig: _mermaidThemeConfig,
      refreshMermaidTheme: _refreshMermaidTheme,
      mermaidStandaloneScript: _mermaidStandaloneScript,
      markdownHeadingSlug: _markdownHeadingSlug,
      hasMarkdownMath: _hasMarkdownMath,
      loadCSS: _loadCSS,
      needsMarkdownPaging: _needsMarkdownPaging,
      canHighlightMarkdownCode: _canHighlightMarkdownCode,
      splitMarkdownSections: _splitMarkdownSections,
      wikilinkHtml: _wikilinkHtml,
      resolveMarkdownHref: _resolveMarkdownHref,
      scrollMarkdownHeading: _scrollMarkdownHeading,
      extractFrontmatter: _extractFrontmatter,
      installMarkdownTasks: _installMarkdownTasks,
      replaceTaskMarkers: _replaceTaskMarkers,
      prepareMarkdownNavigation: _prepareMarkdownNavigation,
      prepareMarkdownMedia: _prepareMarkdownMedia,
      obsidianMarkdown: _obsidianMarkdown,
      installMarkdownGithubHtml: _installMarkdownGithubHtml,
      sanitizeMarkdownHtml: _sanitizeMarkdownHtmlFragment,
      syncMarkdownColorScheme: _syncMarkdownColorScheme,
      installMarkdownImages: _installMarkdownImages,
      installMarkdownLineBreaks: _installMarkdownLineBreaks,
      installMarkdownSvg: _installMarkdownSvg,
      renderMarkdownSvgBlocks: _renderMarkdownSvgBlocks,
      sanitizeAndNormalizeSvg: _sanitizeAndNormalizeSvg,
      svgToDataUri: _svgToDataUri,
      renderImage: _renderImage,
      adaptMermaidPalette: _adaptMermaidPalette,
      canAutoRefresh: _canAutoRefresh,
      buildStandaloneDoc: _buildStandaloneDoc,
      buildArchiveTree: _buildArchiveTree,
      renderArchiveTree: _renderArchiveTree,
      formatBytes: _formatBytes,
      notifyFailure: _notifyFailure,
      shareOrigin: _shareOrigin,
      setLanHost: function (host) { _lanHost = host; },
      loadDockState: _loadDockState,
      persistDockState: _persistDockState,
      dockStateKey: function (serverId, windowId, instanceId) {
        return _dockStateStorageKey(_makeDockContextKey(serverId, windowId, instanceId));
      },
      legacyDockStateKey: LEGACY_DOCK_STATE_KEY,
      dockContextKey: function () { return _dockContextKey; },
      dockCacheKeys: function () { return Array.from(_dockCache.keys()); },
      evictParkedDock: _evictParkedDock,
      dockCurrent: _dockCurrentPreview,
      buildLinkRange: function (logical, f) {
        var start = _logicalStrOffsetToTermPos(logical.rows, f.startCol);
        var end = _logicalStrOffsetToTermPos(logical.rows, f.endCol - 1);
        return { start: start, end: { y: end.y,
          x: end.y === start.y ? Math.max(end.x, start.x) : end.x } };
      },
    },
  };
})();

if (typeof window !== 'undefined') window.FilePreview = FilePreview;
