/* global escapeHtml, navigate, state, api */

var NotificationPanel = (function () {
  var _notifications = [];
  var _isOpen = false;
  var _loaded = false;
  var _deferredRerender = false;
  var MAX_NOTIFICATIONS = 200;
  var DOCUMENT_KEY = 'anymux_document_notifications_v1';
  var _documentOpeners = Object.create(null);
  var _documents = [];
  var _attentionUntil = Object.create(null);
  var _attentionTimer = null;
  var _pendingRemoteSync = Object.create(null);
  var _seenAgentPanes = Object.create(null);
  var FALLBACK_SYNC_DELAY_MS = 150;
  var _interactiveDrafts = Object.create(null);
  function isPreview(n) { return n.type === 'document' || n.type === 'git'; }
  function _activeServerId() {
    return (window.Api && typeof Api.activeServerId === 'function' && Api.activeServerId()) || 'local';
  }
  function _noticeServerId(n) {
    return (n && (n.serverId || (n.target && n.target.serverId))) || _activeServerId();
  }
  function _isBlockingNotice(n) {
    if (!n || isPreview(n)) return false;
    if (n.state === 'waiting_attention' || n.state === 'needs_you' || n.state === 'permission') return true;
    if (n.event === 'PermissionRequest' || n.event === 'permission_wait'
      || n.event === 'Notification' || n.event === 'notification'
      || n.event === 'Elicitation' || n.event === 'elicitation') return true;
    if (n.interactiveKind === 'approval' || n.interactiveKind === 'question' || n.interactiveKind === 'plan' || n.interactiveKind === 'trust' || n.interactiveKind === 'menu') return true;
    return false;
  }
  function _isFailureNotice(n) {
    if (!n || isPreview(n)) return false;
    return n.state === 'failed' || n.event === 'StopFailure' || n.event === 'stop_failure';
  }
  function _isLiveBlockingPane(serverId, paneId) {
    if (!paneId || !window.AgentStatus || typeof AgentStatus.getPane !== 'function') return false;
    var live = AgentStatus.getPane(serverId || _activeServerId(), paneId);
    return Boolean(live && !live.dismissed && live.status === 'permission');
  }
  function _isStaleAgentNotice(n) {
    if (!n || isPreview(n)) return false;
    if (n.stale) return true;
    var workspace = window.AppShell && AppShell.workspace ? AppShell.workspace(_noticeServerId(n)) : null;
    if (workspace && workspace.instanceId) {
      if (n.serverInstance && n.serverInstance !== workspace.instanceId) return true;
      if (!n.serverInstance && n.timestamp) {
        var m = String(workspace.instanceId).match(/^\d+:(\d+)$/);
        if (m && Number(n.timestamp) < Number(m[1]) * 1000 - 2000) return true;
      }
    }
    return false;
  }
  function previewKey(n) {
    var target = n.target;
    return n.serverId && target && target.instanceId && target.windowId
      ? JSON.stringify([n.serverId, target.instanceId, target.windowId, n.type, n.path]) : 'id:' + n.id;
  }
  try {
    var savedDocuments = JSON.parse(window.localStorage.getItem(DOCUMENT_KEY) || '[]');
    var seen = Object.create(null);
    if (Array.isArray(savedDocuments)) _documents = savedDocuments.filter(function (n) {
      if (!n || !isPreview(n) || typeof n.id !== 'string' || typeof n.path !== 'string') return false;
      var key = previewKey(n);
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    }).slice(0, 50);
    if (Array.isArray(savedDocuments) && savedDocuments.length !== _documents.length) _saveDocuments();
  } catch (_) { /* notification history is best effort */ }
  _notifications = _documents.slice();

  function _saveDocuments() {
    try { window.localStorage.setItem(DOCUMENT_KEY, JSON.stringify(_documents)); } catch (_) {}
  }

  /** Browser-local document arrivals share the existing, persistent notice list. */
  function addDocument(notice, open) {
    if (!notice || typeof notice.id !== 'string' || typeof notice.path !== 'string') return;
    var exact = _documents.find(function (n) { return n.id === notice.id; });
    var entry = Object.assign({}, exact, notice, { type: notice.type === 'git' ? 'git' : 'document' });
    var key = previewKey(entry);
    var previous = _documents.find(function (n) { return previewKey(n) === key; });
    // Replayed commits stay acknowledged; an explicit file open can carry new content.
    if (previous && entry.type === 'git' && (previous.commit === entry.commit || (entry.commit === 'WORKTREE' && previous.reminderSeen))) {
      if (previous.commit === entry.commit) {
        if (typeof open === 'function') _documentOpeners[previous.id] = open;
        var nextPaneId = (entry.target && entry.target.paneId) || entry.paneId || null;
        if (nextPaneId && (previous.paneId !== nextPaneId || (previous.target && previous.target.paneId !== nextPaneId))) {
          previous.paneId = nextPaneId;
          if (previous.target) previous.target.paneId = nextPaneId;
          if (entry.commit === 'WORKTREE') {
            if (entry.dirtyCount != null) previous.dirtyCount = entry.dirtyCount;
            if (entry.message) previous.message = entry.message;
          }
          _saveDocuments();
          if (!notice.skipServerSync && window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
            && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
            window.DockSync.sendNoticeOp(previous.serverId, { type: 'upsert', notice: previous });
          }
        }
      }
      return;
    }
    entry.read = notice.read == null ? !!(exact && exact.read) : !!notice.read;
    entry.timestamp = notice.timestamp || Date.now();
    entry.reminderSeen = false;
    if (!entry.read) delete entry.readAt;
    if (typeof open === 'function') _documentOpeners[entry.id] = open;
    _documents = _documents.filter(function (n) { return n.id !== entry.id && previewKey(n) !== key; });
    if (previous) delete _attentionUntil[previous.id];
    if (!entry.read) _attentionUntil[entry.id] = Date.now() + 2400;
    _documents.unshift(entry);
    _documents = _documents.slice(0, 50);
    _notifications = _notifications.filter(function (n) { return !isPreview(n); }).concat(_documents)
      .sort(function (a, b) { return b.timestamp - a.timestamp; });
    Object.keys(_documentOpeners).forEach(function (id) {
      if (!_documents.some(function (n) { return n.id === id; })) delete _documentOpeners[id];
    });
    _saveDocuments();
    if (!notice.skipServerSync && window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
      && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
      window.DockSync.sendNoticeOp(entry.serverId, { type: 'upsert', notice: entry });
    }
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  }

  // --- Server API helpers ---

  function _fetchAll() {
    var serverId = _activeServerId();
    return api.get('/api/notifications').then(function (res) {
      if (res.success && Array.isArray(res.data)) {
        var serverItems = res.data.map(function (n) {
          return n && !n.serverId ? Object.assign({}, n, { serverId: serverId }) : n;
        });
        _notifications = serverItems.concat(_documents).sort(function (a, b) { return b.timestamp - a.timestamp; });
        _loaded = true;
        _reconcileWithAgentStatus(serverId, { syncRemote: false });
        _updateBadge();
        if (_isOpen) _rerenderPanel();
      }
    }).catch(function () { /* ignore */ });
  }

  function _serverMarkRead(id) {
    if (typeof api === 'undefined' || !api || typeof api.post !== 'function') return;
    api.post('/api/notifications/' + id + '/read').catch(function () { /* ignore */ });
  }

  function _serverMarkReadByWindow(session, windowIndex) {
    if (typeof api === 'undefined' || !api || typeof api.post !== 'function') return;
    api.post('/api/notifications/read-by-window', {
      session: session,
      windowIndex: windowIndex,
    }).catch(function () { /* ignore */ });
  }

  function _serverClearAll() {
    if (typeof api === 'undefined' || !api || typeof api.delete !== 'function') return;
    api.delete('/api/notifications').catch(function () { /* ignore */ });
  }

  function _cancelPendingRemoteSync(ids) {
    if (!Array.isArray(ids)) return;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (id && _pendingRemoteSync[id]) {
        clearTimeout(_pendingRemoteSync[id].timer);
        delete _pendingRemoteSync[id];
      }
    }
  }

  function _clearAllPendingRemoteSync() {
    Object.keys(_pendingRemoteSync).forEach(function (id) {
      clearTimeout(_pendingRemoteSync[id].timer);
      delete _pendingRemoteSync[id];
    });
  }

  function _sendServerDismiss(serverId, ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    var sid = serverId || _activeServerId();
    if (window.Api && typeof Api.post === 'function' && typeof Api.nodeUrl === 'function') {
      var dismissUrl = Api.nodeUrl(sid, '/api/notifications/dismiss');
      Promise.resolve(Api.post(dismissUrl, { ids: ids })).catch(function () {
        // Fallback for older remote nodes that do not expose /api/notifications/dismiss.
        ids.forEach(function (id) {
          var readUrl = Api.nodeUrl(sid, '/api/notifications/' + encodeURIComponent(id) + '/read');
          Promise.resolve(Api.post(readUrl)).catch(function () { /* ignore */ });
        });
      });
      return;
    }
    if (sid === _activeServerId() && typeof api !== 'undefined' && api && typeof api.post === 'function') {
      Promise.resolve(api.post('/api/notifications/dismiss', { ids: ids })).catch(function () {
        ids.forEach(function (id) { _serverMarkRead(id); });
      });
    }
  }

  function _scheduleFallbackRemoteSync(removedNotices) {
    if (!Array.isArray(removedNotices) || removedNotices.length === 0) return;
    var byServer = Object.create(null);
    removedNotices.forEach(function (n) {
      if (!n || !n.id || n._ephemeral || isPreview(n)) return;
      var sid = _noticeServerId(n);
      if (!byServer[sid]) byServer[sid] = [];
      byServer[sid].push(n.id);
    });
    Object.keys(byServer).forEach(function (sid) {
      var ids = byServer[sid];
      _cancelPendingRemoteSync(ids);
      var timer = setTimeout(function () {
        var readyIds = [];
        ids.forEach(function (id) {
          if (_pendingRemoteSync[id] && _pendingRemoteSync[id].timer === timer) {
            delete _pendingRemoteSync[id];
            readyIds.push(id);
          }
        });
        if (readyIds.length === 0) return;
        if (typeof document !== 'undefined' && !document.defaultView) return;
        _sendServerDismiss(sid, readyIds);
      }, FALLBACK_SYNC_DELAY_MS);
      ids.forEach(function (id) {
        _pendingRemoteSync[id] = { timer: timer, serverId: sid };
      });
    });
  }

  function _removeLocalById(id) {
    if (!id) return false;
    var before = _notifications.length;
    _notifications = _notifications.filter(function (n) { return isPreview(n) || n.id !== id; });
    delete _attentionUntil[id];
    _cancelPendingRemoteSync([id]);
    return _notifications.length !== before;
  }

  // The macOS shell registers this WKScriptMessageHandler. Browsers do not
  // expose it, so the bridge is inert outside the native app.
  function _postNativeNotification(notification) {
    try {
      var webkit = window.webkit;
      var handlers = webkit && webkit.messageHandlers;
      var handler = handlers && (handlers.anymuxNotification || handlers.tmuxPanelNotification);
      if (!handler || typeof handler.postMessage !== 'function') return;

      var target = notification.target && typeof notification.target === 'object' ? notification.target : null;
      var serverId = String(
        notification.serverId
        || (target && target.serverId)
        || (window.Api && typeof window.Api.activeServerId === 'function' && window.Api.activeServerId())
        || 'local'
      );
      handler.postMessage({
        id: String(notification.id || ''),
        serverId: serverId,
        session: String(notification.session || ''),
        sessionId: String(notification.sessionId || (target && target.sessionId) || ''),
        windowIndex: String(notification.windowIndex ?? ''),
        windowId: String(notification.windowId || (target && target.windowId) || ''),
        windowName: String(notification.windowName || ''),
        paneId: String(notification.paneId || (target && target.paneId) || ''),
        command: notification.type === 'agent-event'
          ? String(_notificationText(notification) || notification.command || '')
          : String(notification.command || notification.reason || notification.state || ''),
      });
    } catch (_err) {
      // Native notification delivery must never break the in-page panel.
    }
  }

  // NOTE: Do not call _fetchAll() here — this IIFE runs before app.js
  // creates the `api` object. Instead, app.js calls NotificationPanel.refresh()
  // after the StatusSocket connects.

  function _handleServerMutation(payload) {
    var payloadServerId = payload.serverId || _activeServerId();
    if (payload.action === 'remove') {
      var idSet = Object.create(null);
      var hasIds = false;
      if (Array.isArray(payload.ids)) {
        _cancelPendingRemoteSync(payload.ids);
        payload.ids.forEach(function (id) {
          if (id) { idSet[String(id)] = true; hasIds = true; }
        });
      }
      var paneIdSet = Object.create(null);
      var hasPaneIds = false;
      if (payload.paneId) { paneIdSet[String(payload.paneId)] = true; hasPaneIds = true; }
      if (Array.isArray(payload.paneIds)) {
        payload.paneIds.forEach(function (pid) {
          if (pid) { paneIdSet[String(pid)] = true; hasPaneIds = true; }
        });
      }
      var windowIdSet = Object.create(null);
      var hasWindowIds = false;
      if (payload.windowId) { windowIdSet[String(payload.windowId)] = true; hasWindowIds = true; }
      if (Array.isArray(payload.windowIds)) {
        payload.windowIds.forEach(function (wid) {
          if (wid) { windowIdSet[String(wid)] = true; hasWindowIds = true; }
        });
      }
      var onlyBlocking = Boolean(payload.onlyBlocking);
      var excludeBlocking = Boolean(payload.excludeBlocking);
      var before = _notifications.length;
      _notifications = _notifications.filter(function (n) {
        if (isPreview(n)) return true;
        var matched = false;
        if (hasIds) {
          matched = Boolean(idSet[n.id]);
        } else if (hasPaneIds || hasWindowIds) {
          if (_noticeServerId(n) === payloadServerId) {
            var hitPane = Boolean(hasPaneIds && n.paneId && paneIdSet[n.paneId]);
            var hitWin = Boolean(hasWindowIds && n.windowId && windowIdSet[n.windowId]);
            if (hitPane || hitWin) {
              var blocking = _isBlockingNotice(n);
              matched = (!onlyBlocking || blocking) && (!excludeBlocking || !blocking);
            }
          }
        }
        if (matched) {
          delete _attentionUntil[n.id];
          _cancelPendingRemoteSync([n.id]);
          return false;
        }
        return true;
      });
      if (_notifications.length !== before || hasIds || hasPaneIds || hasWindowIds) {
        _updateBadge();
        _syncAttention();
        if (_isOpen) _rerenderPanel();
      }
      return;
    }

    if (payload.action === 'read') {
      var readSet = Object.create(null);
      if (Array.isArray(payload.ids)) {
        payload.ids.forEach(function (id) { if (id) readSet[String(id)] = true; });
      }
      var readChanged = false;
      var now = Date.now();
      _notifications.forEach(function (n) {
        if (isPreview(n) || !readSet[n.id] || n.read) return;
        n.read = true;
        n.readAt = now;
        delete _attentionUntil[n.id];
        readChanged = true;
      });
      if (readChanged) {
        _updateBadge();
        _syncAttention();
        if (_isOpen) _rerenderPanel();
      }
      return;
    }

    if (payload.action === 'clear') {
      var beforeClear = _notifications.length;
      _notifications = _notifications.filter(function (n) {
        if (isPreview(n)) return true;
        if (_noticeServerId(n) !== payloadServerId) return true;
        delete _attentionUntil[n.id];
        _cancelPendingRemoteSync([n.id]);
        return false;
      });
      if (_notifications.length !== beforeClear) {
        _updateBadge();
        _syncAttention();
        if (_isOpen) _rerenderPanel(true);
      }
      return;
    }

    if (payload.action === 'sync' && Array.isArray(payload.notifications)) {
      var synced = payload.notifications.map(function (n) {
        return n && !n.serverId ? Object.assign({}, n, { serverId: payloadServerId }) : n;
      });
      var keptOthers = _notifications.filter(function (n) {
        if (isPreview(n)) return true;
        if (_noticeServerId(n) !== payloadServerId) return true;
        delete _attentionUntil[n.id];
        _cancelPendingRemoteSync([n.id]);
        return false;
      });
      _notifications = synced.concat(keptOthers).sort(function (a, b) { return b.timestamp - a.timestamp; });
      _reconcileWithAgentStatus(payloadServerId, { syncRemote: false });
      _updateBadge();
      _syncAttention();
      if (_isOpen) _rerenderPanel();
    }
  }

  /**
   * Handle real-time notifications (and removal/sync mutations) pushed via WebSocket.
   * Called from app.js when a { type: 'notifications', data: ... } message arrives.
   */
  function handleServerPush(newNotifications) {
    if (newNotifications && !Array.isArray(newNotifications) && typeof newNotifications === 'object') {
      _handleServerMutation(newNotifications);
      return;
    }
    if (!Array.isArray(newNotifications)) return;
    var activeServer = (window.Api && typeof Api.activeServerId === 'function') ? Api.activeServerId() : '';
    for (var i = 0; i < newNotifications.length; i++) {
      var raw = newNotifications[i];
      if (!raw) continue;
      var n = (activeServer && !raw.serverId) ? Object.assign({}, raw, { serverId: activeServer }) : raw;
      // Skip if already exists (dedup by id)
      var exists = _notifications.some(function (existing) { return existing.id === n.id; });
      if (!exists) {
        var wbCtx = window.Workbench && typeof window.Workbench.currentContext === 'function'
          ? window.Workbench.currentContext()
          : (window.Workbench && typeof window.Workbench.context === 'function' ? window.Workbench.context() : null);
        var hasWbPane = Boolean(wbCtx && wbCtx.paneId);
        var isCurrentWindow = Boolean(
          typeof state !== 'undefined' &&
          state.currentTab === 'terminal' &&
          state.currentSession === n.session &&
          String(state.currentWindow) === String(n.windowIndex) &&
          (!n.paneId || !hasWbPane || wbCtx.paneId === n.paneId)
        );
        var activePaneFocused = document.visibilityState !== 'hidden'
          && Boolean(wbCtx && n.paneId && wbCtx.paneId === n.paneId
            && (!wbCtx.serverId || !n.serverId || wbCtx.serverId === n.serverId));
        var viewedNow = isCurrentWindow || activePaneFocused;

        if (viewedNow) {
          n.read = true;
          n.readAt = Date.now();
          _serverMarkRead(n.id);
          if (!_isBlockingNotice(n)) {
            if (window.Api && typeof Api.post === 'function' && typeof Api.nodeUrl === 'function') {
              _sendServerDismiss(_noticeServerId(n), [n.id]);
            }
            continue;
          }
        }
        _notifications.unshift(n);
        if (!n.read) _attentionUntil[n.id] = Date.now() + 2400;
        if (!viewedNow) {
          _postNativeNotification(n);
        }
      }
    }
    if (_notifications.length > MAX_NOTIFICATIONS) {
      _notifications.length = MAX_NOTIFICATIONS;
    }
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  }

  function markRead(id) {
    var n = _notifications.find(function (n) { return n.id === id; });
    if (n && !n.read) {
      n.read = true;
      n.readAt = Date.now();
      delete _attentionUntil[id];
      _updateBadge();
      _syncAttention();
      if (isPreview(n)) {
        _saveDocuments();
        if (window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
          && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
          window.DockSync.sendNoticeOp(n.serverId, {
            type: 'mark-read',
            id: n.id,
            path: n.path,
            noticeType: n.type,
            commit: n.commit || null,
            instanceId: n.target && n.target.instanceId,
            windowId: n.target && n.target.windowId,
          });
        }
      } else _serverMarkRead(id);
    }
  }

  function clearAll() {
    _notifications = [];
    _documents = [];
    _documentOpeners = Object.create(null);
    _attentionUntil = Object.create(null);
    _clearAllPendingRemoteSync();
    _saveDocuments();
    if (window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
      && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
      var activeServer = (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
      window.DockSync.sendNoticeOp(activeServer, { type: 'clear' });
    }
    _updateBadge();
    _syncAttention();
    _serverClearAll();
    if (_isOpen) _rerenderPanel(true);
  }

  function unreadCount() {
    return _notifications.filter(function (n) { return !n.read; }).length;
  }

  function needsYou() {
    var activeServer = _activeServerId();
    var items = [];
    _notifications.forEach(function (n) {
      if (n.read || _isStaleAgentNotice(n)) return;
      var blocking = _isBlockingNotice(n);
      var failure = _isFailureNotice(n);
      if (!blocking && !failure) return;
      var sid = _noticeServerId(n);
      var live = (n.paneId && window.AgentStatus && typeof AgentStatus.getPane === 'function')
        ? AgentStatus.getPane(sid, n.paneId)
        : null;
      if (live) {
        if (live.dismissed) return;
        if (blocking && live.status !== 'permission') return;
        if (failure && live.status !== 'failed') return;
      }
      var snap = (window.AgentStatus && typeof AgentStatus.getSnapshot === 'function')
        ? AgentStatus.getSnapshot(sid)
        : null;
      var ws = window.AppShell && AppShell.workspace ? AppShell.workspace(sid) : null;
      items.push(Object.assign({}, n, {
        interactivePrompt: n.interactivePrompt || (live && live.interactivePrompt) || '',
        interactiveKind: n.interactiveKind || (live && live.interactiveKind) || '',
        agentType: n.agentType || (live && live.agentType) || n.source || '',
        toolName: n.toolName || (live && live.toolName) || '',
        asyncAttention: Boolean(n.asyncAttention || (live && live.asyncAttention)),
        updatedAt: Number((live && live.updatedAt) || n.updatedAt || n.timestamp || 0),
        stateStartedAt: Number((live && live.stateStartedAt) || n.stateStartedAt || 0),
        serverInstance: n.serverInstance || (snap && snap.serverInstance) || (ws && ws.instanceId) || '',
      }));
    });
    if (window.AgentStatus && typeof AgentStatus.getAttentionPanes === 'function') {
      var seenPanes = Object.create(null);
      items.forEach(function (n) {
        if (n.paneId) seenPanes[_noticeServerId(n) + '\u0000' + n.paneId] = true;
      });
      var livePanes = AgentStatus.getAttentionPanes(activeServer) || [];
      var activeSnap = typeof AgentStatus.getSnapshot === 'function' ? AgentStatus.getSnapshot(activeServer) : null;
      var activeWs = window.AppShell && AppShell.workspace ? AppShell.workspace(activeServer) : null;
      livePanes.forEach(function (entry) {
        if (!entry || !entry.paneId) return;
        var entryServer = entry.serverId || activeServer;
        var paneKey = entryServer + '\u0000' + entry.paneId;
        if (seenPanes[paneKey]) return;
        seenPanes[paneKey] = true;
        var promptReason = (window.AgentIcons && typeof window.AgentIcons.formatInteractivePrompt === 'function')
          ? window.AgentIcons.formatInteractivePrompt(entry.interactivePrompt, entry.reason, entry.toolName)
          : (entry.reason || '');
        items.push({
          id: 'agent-status:' + entryServer + ':' + entry.paneId,
          type: 'agent-event',
          state: entry.status === 'failed' ? 'failed' : 'waiting_attention',
          interactivePrompt: entry.interactivePrompt || '',
          interactiveKind: entry.interactiveKind || '',
          agentType: entry.agentType || entry.appKind || '',
          toolName: entry.toolName || '',
          asyncAttention: Boolean(entry.asyncAttention),
          source: entry.agentType || entry.appKind || 'agent',
          session: entry.session || '',
          sessionId: entry.sessionId || '',
          windowIndex: entry.windowIndex ?? '',
          windowId: entry.windowId || '',
          windowName: entry.windowName || '',
          paneId: entry.paneId,
          serverId: entryServer,
          serverInstance: entry.serverInstance || (activeSnap && activeSnap.serverInstance) || (activeWs && activeWs.instanceId) || '',
          reason: promptReason || entry.lastMessage || entry.prompt || entry.label || '',
          updatedAt: Number(entry.updatedAt || 0),
          stateStartedAt: Number(entry.stateStartedAt || 0),
          timestamp: entry.updatedAt || Date.now(),
          read: false,
          _ephemeral: true,
        });
      });
    }
    return items;
  }

  function markReadByPane(paneId, opts) {
    if (!paneId) return;
    var target = String(paneId);
    var targetServer = (opts && opts.serverId) || '';
    var includeBlocking = Boolean(opts && opts.includeBlocking);
    var removed = [];
    var next = [];
    _notifications.forEach(function (n) {
      if (isPreview(n) || n.paneId !== target) {
        next.push(n);
        return;
      }
      var sid = _noticeServerId(n);
      if (targetServer && sid !== targetServer) {
        next.push(n);
        return;
      }
      if (!includeBlocking && _isBlockingNotice(n) && _isLiveBlockingPane(sid, target)) {
        next.push(n);
        return;
      }
      delete _attentionUntil[n.id];
      _cancelPendingRemoteSync([n.id]);
      removed.push(n);
    });
    if (removed.length > 0) {
      _notifications = next;
      var byServer = Object.create(null);
      removed.forEach(function (n) {
        if (!n.read) _serverMarkRead(n.id);
        var sid = _noticeServerId(n);
        if (!byServer[sid]) byServer[sid] = [];
        byServer[sid].push(n.id);
      });
      if (window.Api && typeof Api.post === 'function' && typeof Api.nodeUrl === 'function') {
        Object.keys(byServer).forEach(function (sid) {
          _sendServerDismiss(sid, byServer[sid]);
        });
      }
      _updateBadge();
      _syncAttention();
      if (_isOpen) _rerenderPanel();
    }
  }

  function _notifyChanged() {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent('notifications-changed')); } catch (_) {}
    }
  }

  function _updateBadge() {
    var count = unreadCount();
    var badges = document.querySelectorAll('.notification-bell-count');
    badges.forEach(function (el) {
      el.textContent = count;
      el.style.display = count > 0 ? '' : 'none';
    });
    var waiting = needsYou();
    var pill = document.getElementById('ms-needs-you-pill');
    if (pill) {
      pill.hidden = waiting.length === 0;
      var unreadPreviewCount = _notifications.filter(function (n) { return !n.read && isPreview(n); }).length;
      if (waiting.length > 0) {
        pill.textContent = unreadPreviewCount > 0
          ? ('◆ 待处理 ' + waiting.length + ' · 未读 ' + unreadPreviewCount)
          : ('◆ 待处理 ' + waiting.length);
        var pillTitle = waiting.length + ' 个 Agent 等待处理'
          + (unreadPreviewCount > 0 ? ('，另有 ' + unreadPreviewCount + ' 条未读文档/Git 通知') : '');
        pill.title = pillTitle;
        pill.setAttribute('aria-label', pillTitle);
      } else {
        pill.textContent = '';
        pill.title = '';
        pill.setAttribute('aria-label', '待处理 Agent');
      }
    }
    _notifyChanged();
  }

  function _relativeTime(ts) {
    var diff = Math.floor((Date.now() - ts) / 1000);
    if (diff < 60) return diff + 's';
    if (diff < 3600) return Math.floor(diff / 60) + 'm';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h';
    return Math.floor(diff / 86400) + 'd';
  }

  var _closeHandler = null;
  var _closeTimer = null;
  var _anchor = null;

  function _closePanel() {
    var panel = document.getElementById('notification-panel');
    var overlay = document.getElementById('notification-sheet-overlay');
    if (panel) panel.remove();
    if (overlay) overlay.remove();
    if (_anchor) _anchor.setAttribute('aria-expanded', 'false');
    _anchor = null;
    _isOpen = false;
    _deferredRerender = false;
    _interactiveDrafts = Object.create(null);
    clearTimeout(_closeTimer);
    if (_closeHandler) document.removeEventListener('click', _closeHandler);
    _closeHandler = null;
    document.removeEventListener('keydown', _onKeydown, true);
    window.removeEventListener('resize', _closePanel);
    window.removeEventListener('hashchange', _closePanel);
  }

  function _onKeydown(event) {
    if (event.key !== 'Escape') return;
    if (document.querySelector('.modal-overlay, .blk-dialog-overlay')) return;
    event.preventDefault();
    event.stopPropagation();
    var anchor = _anchor;
    _closePanel();
    if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  function _notificationText(n) {
    if (isPreview(n)) {
      var name = n.path.split('/').pop();
      return (n.message || '新文档') + ((n.message || '').indexOf(name) >= 0 ? '' : ' · ' + name);
    }
    if (n.type !== 'agent-event') {
      return '命令完成: ' + (n.command || '');
    }
    var labels = {
      waiting_attention: '等待交互',
      agent_stopped: 'Agent 已停止',
      session_ended: '会话已结束',
      process_exited: '进程已退出',
      failed: 'Agent 异常停止'
    };
    var label = labels[n.state] || 'Agent 事件';
    var parts = [label];
    if (n.source) parts.push(n.source);
    var detailReason = n.reason || '';
    if (window.AgentIcons && typeof window.AgentIcons.formatInteractivePrompt === 'function') {
      if (n.interactivePrompt && (!detailReason || String(detailReason).trim().charAt(0) === '{')) {
        detailReason = window.AgentIcons.formatInteractivePrompt(n.interactivePrompt, detailReason, n.toolName) || detailReason;
      } else if (typeof detailReason === 'string' && detailReason.trim().charAt(0) === '{') {
        detailReason = window.AgentIcons.formatInteractivePrompt(detailReason, '', n.toolName) || detailReason;
      }
    }
    if (detailReason) parts.push(detailReason);
    else if (n.command) parts.push(n.command);
    return parts.join(' · ');
  }

  function _commandName(command) {
    return String(command || '').replace(/\\\\/g, '\\').split(/[\\/]/).pop().replace(/\.exe$/i, '');
  }

  function _formatPaneLabel(n) {
    if (!n) return '';
    var serverId = n.serverId || (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
    var workspace = window.AppShell && AppShell.workspace ? AppShell.workspace(serverId) : null;
    var pane = null;
    if (n.paneId && workspace && Array.isArray(workspace.sessions)) {
      for (var si = 0; si < workspace.sessions.length && !pane; si++) {
        var wins = workspace.sessions[si].windows || [];
        for (var wi = 0; wi < wins.length && !pane; wi++) {
          var panes = wins[wi].panes || [];
          for (var pi = 0; pi < panes.length; pi++) {
            if (panes[pi] && panes[pi].id === n.paneId) { pane = panes[pi]; break; }
          }
        }
      }
    }
    if (pane) {
      var tag = pane.label ? '[' + pane.label + '] ' : '';
      var idx = Number.isInteger(pane.index) && pane.index >= 0 ? pane.index + ':' : '';
      var app = _commandName(pane.command) || n.source || '窗格';
      return tag + idx + app;
    }
    if (n.source) return n.source;
    return '';
  }

  function _hasFocusedReplyInput(panel) {
    var active = document.activeElement;
    if (!panel || !active || !panel.contains(active) || !active.classList) {
      return false;
    }
    var isLegacyInput = active.classList.contains('notification-reply-input');
    var isInteractiveInput = active.classList.contains('iq-input');
    if (!isLegacyInput && !isInteractiveInput) {
      return false;
    }
    var host = isLegacyInput
      ? (active.closest ? active.closest('.notification-reply-form') : active.parentElement)
      : (active.closest ? active.closest('.notification-interactive-host') : active.parentElement);
    var replyId = host && host.getAttribute
      ? (host.getAttribute(isLegacyInput ? 'data-reply-id' : 'data-interactive-id') || '')
      : '';
    if (!replyId) return true;
    return needsYou().some(function (n) { return n.id === replyId; });
  }

  function _rerenderPanel(force) {
    var panel = document.getElementById('notification-panel');
    if (!panel) return;
    if (!force && _hasFocusedReplyInput(panel)) {
      _deferredRerender = true;
      return;
    }
    _deferredRerender = false;
    _renderInto(panel, false);
  }

  function render(event, anchor) {
    // Stop the click from propagating to the document close handler
    if (event && event.stopPropagation) event.stopPropagation();

    var isMobile = window.MobileUI ? window.MobileUI.isMobile() : window.innerWidth < 768;
    if (isMobile) {
      // Mobile: bottom sheet with overlay
      var existing = document.getElementById('notification-panel');
      if (existing) {
        _closePanel();
        return;
      }

      var overlay = document.createElement('div');
      overlay.id = 'notification-sheet-overlay';
      overlay.className = 'notification-sheet-overlay';

      var panel = document.createElement('div');
      panel.id = 'notification-panel';
      panel.className = 'notification-panel notification-mobile-sheet';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', '通知');
      panel.setAttribute('aria-modal', 'true');
      _renderInto(panel, false);

      document.body.appendChild(overlay);
      document.body.appendChild(panel);
      var mobileBell = anchor || (event && event.currentTarget);
      if (mobileBell && typeof mobileBell.setAttribute === 'function' && mobileBell !== document) {
        _anchor = mobileBell;
        mobileBell.setAttribute('aria-expanded', 'true');
      }
      _isOpen = true;

      overlay.addEventListener('click', _closePanel);
      document.addEventListener('keydown', _onKeydown, true);
      window.addEventListener('hashchange', _closePanel);
      panel.tabIndex = -1;
      try { panel.focus({ preventScroll: true }); } catch (_) {}
    } else {
      // Toggle: if already open, close it
      var existing = document.getElementById('notification-panel');
      if (existing) {
        _closePanel();
        return;
      }

      var panel = document.createElement('div');
      panel.id = 'notification-panel';
      panel.className = 'notification-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', '通知');
      panel.tabIndex = -1;
      _renderInto(panel, false);
      document.body.appendChild(panel);

      // Position below the bell icon that was clicked
      var bell = anchor || (event && event.currentTarget);
      var rect = null;
      var findVisibleBell = function () {
        return Array.from(document.querySelectorAll('#ms-needs-you-pill:not([hidden]),.workspace-notification,.notification-bell,[data-action="notifications"]'))
          .find(function (button) { return button.getClientRects().length > 0; });
      };
      if (!bell || typeof bell.getBoundingClientRect !== 'function') {
        bell = findVisibleBell();
      } else {
        rect = bell.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0 && rect.right === 0 && rect.bottom === 0) {
          var fallbackBell = findVisibleBell();
          if (fallbackBell && fallbackBell !== bell) {
            bell = fallbackBell;
            rect = null;
          }
        }
      }
      if (bell) {
        if (!rect) rect = bell.getBoundingClientRect();
        var size = panel.getBoundingClientRect();
        var panelW = panel.offsetWidth || size.width || Math.min(360, window.innerWidth - 24);
        var height = panel.offsetHeight || size.height;
        var top = rect.bottom + 4;
        if (top + height > window.innerHeight - 12) top = (rect.top || 0) - height - 4;
        panel.style.top = Math.max(12, Math.min(top, window.innerHeight - height - 12)) + 'px';
        var left = typeof rect.right === 'number'
          ? Math.max(8, Math.min(rect.right - panelW, window.innerWidth - panelW - 12))
          : Math.max(8, Math.min(rect.left || 0, window.innerWidth - panelW - 12));
        panel.style.left = left + 'px';
        panel.style.right = 'auto';
        _anchor = bell;
        bell.setAttribute('aria-expanded', 'true');
      }

      _isOpen = true;
      try { panel.focus({ preventScroll: true }); } catch (_) {}

      // Close on outside click (delay to avoid catching current click)
      _closeHandler = function (e) {
        if (e.target && e.target.closest && e.target.closest('.modal-overlay, .blk-dialog-overlay')) return;
        if (!panel.contains(e.target) && !(_anchor && _anchor.contains(e.target))) _closePanel();
      };
      _closeTimer = setTimeout(function () {
        document.addEventListener('click', _closeHandler);
      }, 10);
      document.addEventListener('keydown', _onKeydown, true);
      window.addEventListener('resize', _closePanel);
      window.addEventListener('hashchange', _closePanel);
    }
  }

  function _renderInto(container, isMobile) {
    var drafts = Object.create(null);
    var prevList = container.querySelector('.notification-list');
    var prevScrollTop = prevList ? prevList.scrollTop : 0;
    container.querySelectorAll('.notification-reply-form').forEach(function (form) {
      var rid = form.getAttribute('data-reply-id');
      var inp = form.querySelector('.notification-reply-input');
      if (rid && inp && inp.value) drafts[rid] = inp.value;
    });

    var esc = typeof escapeHtml === 'function' ? escapeHtml : function (v) { return String(v == null ? '' : v); };
    var waitingList = needsYou();
    var parsedById = Object.create(null);
    var canMountInteractive = Boolean(
      window.AgentIcons
      && typeof window.AgentIcons.parseInteractivePrompt === 'function'
      && typeof window.AgentIcons.mountInteractivePrompt === 'function'
    );
    var isEmpty = _notifications.length === 0 && waitingList.length === 0;
    var disabledAttr = isEmpty ? ' disabled' : '';

    var html = '';
    if (isMobile) {
      html += '<div class="notification-mobile-header">';
      html += '<button class="notification-back-btn" onclick="navigate(\'windows\')">&larr; 通知</button>';
      html += '<button type="button" class="notification-clear-btn"' + disabledAttr + '>全部清除</button>';
      html += '</div>';
    } else {
      html += '<div class="notification-panel-header">';
      html += '<span class="notification-panel-title"><svg class="notification-title-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg> 通知 <span class="notification-bell-count" style="' +
        (unreadCount() > 0 ? '' : 'display:none') + '">' + unreadCount() + '</span></span>';
      html += '<button type="button" class="notification-clear-btn"' + disabledAttr + '>全部清除</button>';
      html += '</div>';
    }

    if (isEmpty) {
      html += '<div class="notification-empty">暂无通知</div>';
    } else {
      if (waitingList.length > 0) {
        html += '<div class="notification-needs-you" aria-label="待处理 Agent">';
        html += '<div class="notification-needs-you-head"><span>◆ 待处理 (' + waitingList.length + ')</span></div>';
        waitingList.forEach(function (n) {
          var baseName = n.windowName || n.session || n.source || 'Agent';
          var paneLabel = _formatPaneLabel(n);
          var label = (paneLabel && paneLabel !== baseName) ? (baseName + ' · ' + paneLabel) : baseName;
          var parsedPrompt = (n.paneId && canMountInteractive && n.state !== 'failed')
            ? window.AgentIcons.parseInteractivePrompt(n.interactivePrompt, {
                agentType: n.agentType || n.source,
                toolName: n.toolName,
                interactiveKind: n.interactiveKind,
                reason: n.reason,
                asyncAttention: n.asyncAttention,
              })
            : null;
          if (parsedPrompt) parsedById[n.id] = parsedPrompt;
          html += '<div class="notification-needs-you-item' + (parsedPrompt ? (' has-interactive is-kind-' + esc(parsedPrompt.kind)) : '') + '" data-notif-id="' + esc(n.id) + '">';
          html += '<div class="notification-needs-you-row">';
          html += '<span class="notification-needs-you-target">' + esc(label) + '</span>';
          html += '<span class="notification-item-time">' + _relativeTime(n.timestamp) + '</span>';
          html += '<button type="button" class="notification-jump-btn" data-jump-id="' + esc(n.id) + '">跳转</button>';
          html += '<button type="button" class="notification-dismiss-btn" data-dismiss-id="' + esc(n.id) + '" aria-label="忽略此提醒">忽略</button>';
          html += '</div>';
          if (parsedPrompt) {
            html += '<div class="notification-interactive-host" data-interactive-id="' + esc(n.id) + '"></div>';
          } else {
            html += '<div class="notification-needs-you-msg">' + esc(_notificationText(n)) + '</div>';
            if (n.paneId) {
              html += '<form class="notification-reply-form" data-reply-id="' + esc(n.id) + '">';
              html += '<input type="text" class="notification-reply-input" placeholder="输入回复…" aria-label="回复到 ' + esc(label) + '">';
              html += '<button type="submit" class="notification-reply-btn">填入</button>';
              html += '</form>';
            }
          }
          html += '</div>';
        });
        html += '</div>';
      }
      if (_notifications.length > 0) {
        html += '<div class="notification-list">';
        _notifications.forEach(function (n) {
          var readClass = n.read ? ' notification-item-read' : '';
          var staleClass = _isStaleAgentNotice(n) ? ' notification-item-stale' : '';
          html += '<div class="notification-item' + readClass + staleClass + '" role="button" tabindex="0" data-notif-id="' + esc(n.id) +
            '" data-session="' + esc(n.session) +
            '" data-window-index="' + n.windowIndex +
            '" data-pane-id="' + esc(n.paneId || '') + '">';
          html += '<div class="notification-item-header">';
          var hasWindowIndex = n.windowIndex !== '' && n.windowIndex !== null && n.windowIndex !== undefined;
          var displayName = n.windowName
            ? (hasWindowIndex ? n.windowIndex + ': ' : '') + n.windowName
            : (hasWindowIndex ? '窗口 ' + n.windowIndex : (n.session || n.source || 'Agent'));
          html += '<span class="notification-item-target">' + esc(displayName) + '</span>';
          html += '<span class="notification-item-time">' + _relativeTime(n.timestamp) + '</span>';
          html += '</div>';
          var text = _notificationText(n);
          html += '<div class="notification-item-command">' + esc(text) + '</div>';
          html += '</div>';
        });
        html += '</div>';
      }
    }

    var findNoticeById = function (id) {
      return waitingList.find(function (n) { return n.id === id; })
        || _notifications.find(function (n) { return n.id === id; });
    };

    container.innerHTML = html;
    var nextList = container.querySelector('.notification-list');
    if (nextList && prevScrollTop > 0) nextList.scrollTop = prevScrollTop;
    container.querySelector('.notification-clear-btn').addEventListener('click', function (event) {
      // Rerender replaces the clicked node. Keep the outside-click listener
      // from mistaking that detached target for a click outside the panel.
      event.stopPropagation();
      if (isEmpty) return;
      var confirmOpts = {
        title: '清除全部通知',
        message: '确定清除全部通知与文档提醒历史？',
        confirmText: '全部清除',
        danger: true,
      };
      if (typeof window.showConfirm === 'function') {
        window.showConfirm(confirmOpts).then(function (ok) { if (ok) clearAll(); });
        return;
      }
      if (window.Blocks && window.Blocks.ui && typeof window.Blocks.ui.confirmAction === 'function') {
        window.Blocks.ui.confirmAction({
          title: confirmOpts.title,
          message: confirmOpts.message,
          confirmLabel: confirmOpts.confirmText,
          danger: true,
        }).then(function (ok) { if (ok) clearAll(); });
        return;
      }
      clearAll();
    });

    container.querySelectorAll('.notification-jump-btn').forEach(function (btn) {
      btn.addEventListener('click', function (event) {
        event.stopPropagation();
        var id = btn.getAttribute('data-jump-id');
        var notice = findNoticeById(id);
        if (!notice) return;
        _jumpToNotice(notice);
        _closePanel();
      });
    });

    container.querySelectorAll('.notification-dismiss-btn').forEach(function (btn) {
      btn.addEventListener('click', function (event) {
        event.stopPropagation();
        var id = btn.getAttribute('data-dismiss-id');
        var notice = findNoticeById(id);
        if (!notice) return;
        var sid = _noticeServerId(notice);
        if (notice.paneId && window.AgentStatus && typeof AgentStatus.acknowledge === 'function') {
          AgentStatus.acknowledge(sid, {
            paneId: notice.paneId,
            windowId: notice.windowId || '',
            sessionId: notice.sessionId || '',
            includeAttention: true,
          });
        }
        if (!notice._ephemeral) {
          _removeLocalById(notice.id);
          _sendServerDismiss(sid, [notice.id]);
        }
        delete _interactiveDrafts[notice.id];
        _updateBadge();
        _syncAttention();
        if (_isOpen) _rerenderPanel(true);
      });
    });

    if (canMountInteractive) {
      container.querySelectorAll('.notification-interactive-host').forEach(function (host) {
        var id = host.getAttribute('data-interactive-id');
        var notice = findNoticeById(id);
        var parsed = parsedById[id];
        if (!notice || !parsed) return;
        var sid = notice.serverId || (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
        var draft = _interactiveDrafts[id] || (_interactiveDrafts[id] = { step: 0, selections: [] });
        window.AgentIcons.mountInteractivePrompt(host, {
          parsed: parsed,
          serverId: sid,
          paneId: notice.paneId,
          serverInstance: notice.serverInstance || '',
          baselineUpdatedAt: notice.updatedAt || 0,
          baselineStateStartedAt: notice.stateStartedAt || 0,
          compact: false,
          showFreeform: true,
          draftState: draft,
          onJump: function () {
            _jumpToNotice(notice);
            _closePanel();
          },
          onSuccess: function () {
            delete _interactiveDrafts[id];
            if (!notice._ephemeral) {
              _removeLocalById(notice.id);
              _sendServerDismiss(sid, [notice.id]);
            }
            _updateBadge();
            _syncAttention();
            if (needsYou().length === 0) _closePanel();
            else if (_isOpen) _rerenderPanel(true);
          },
          onError: function (res) {
            if (res && res.status === 409) {
              delete _interactiveDrafts[id];
              if (_isOpen) _rerenderPanel(true);
            }
          },
          onFocusChange: function (focused) {
            if (!focused && _deferredRerender && _isOpen) _rerenderPanel(true);
          },
        });
      });
    }

    container.querySelectorAll('.notification-reply-form').forEach(function (form) {
      var rid = form.getAttribute('data-reply-id');
      var input = form.querySelector('.notification-reply-input');
      if (rid && input && drafts[rid]) input.value = drafts[rid];
      if (input) {
        input.addEventListener('blur', function () {
          if (_deferredRerender && _isOpen) _rerenderPanel(true);
        });
      }
      form.addEventListener('click', function (event) { event.stopPropagation(); });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        event.stopPropagation();
        var id = form.getAttribute('data-reply-id');
        var notice = findNoticeById(id);
        var text = input ? input.value : '';
        var submitBtn = form.querySelector('.notification-reply-btn');
        if (!notice || !text.trim()) return;
        if ((input && input.disabled) || (submitBtn && submitBtn.disabled)) return;
        if (input) input.disabled = true;
        if (submitBtn) submitBtn.disabled = true;
        _prefillReply(notice, text).then(function (ok) {
          if (ok) {
            if (input) input.value = '';
            var sid = _noticeServerId(notice);
            _closePanel();
            if (notice.paneId && window.AgentStatus && typeof AgentStatus.acknowledge === 'function') {
              AgentStatus.acknowledge(sid, {
                paneId: notice.paneId,
                windowId: notice.windowId || '',
                sessionId: notice.sessionId || '',
                includeAttention: true,
              });
            }
            if (!notice._ephemeral) {
              _removeLocalById(notice.id);
              _sendServerDismiss(sid, [notice.id]);
              _updateBadge();
              _syncAttention();
            }
          } else {
            if (input && input.isConnected) {
              input.disabled = false;
              input.focus({ preventScroll: true });
            }
            if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
            if (_deferredRerender && _isOpen) _rerenderPanel(true);
          }
        });
      });
    });

    container.querySelectorAll('.notification-item').forEach(function (el) {
      el.addEventListener('click', function () {
        var id = el.getAttribute('data-notif-id');
        var sess = el.getAttribute('data-session');
        var winIdx = el.getAttribute('data-window-index');
        var paneId = el.getAttribute('data-pane-id') || '';
        var notice = _notifications.find(function (n) { return n.id === id; });
        if (notice && isPreview(notice)) {
          _openPreview(notice);
        } else if (notice && _isStaleAgentNotice(notice)) {
          markRead(id);
          if (window.AppShell && AppShell.toast) AppShell.toast('原窗格所属 tmux 已重启，无法跳转');
        } else if (notice && (notice.paneId || (typeof navigate === 'function' && winIdx !== '' && winIdx !== null))) {
          _jumpToNotice(notice);
        } else if (typeof navigate === 'function' && winIdx !== '' && winIdx !== null) {
          markRead(id);
          navigate('terminal', { currentSession: sess, currentWindow: winIdx, currentPane: paneId || null });
        } else {
          markRead(id);
        }
        _closePanel();
      });
      el.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); el.click(); }
      });
    });
  }

  function markReadByWindow(session, windowIndex) {
    var activeServer = _activeServerId();
    var removed = [];
    var next = [];
    _notifications.forEach(function (n) {
      // Visiting a terminal window does not mean its document tabs were read
      // (the dock may be collapsed), and names/indexes are not global IDs.
      if (isPreview(n)) {
        next.push(n);
        return;
      }
      if (
        _noticeServerId(n) === activeServer
        && n.session === session
        && String(n.windowIndex) === String(windowIndex)
      ) {
        // Keep active blocking permission/question prompts until actually answered/dismissed.
        if (_isBlockingNotice(n) && _isLiveBlockingPane(activeServer, n.paneId)) {
          next.push(n);
          return;
        }
        delete _attentionUntil[n.id];
        _cancelPendingRemoteSync([n.id]);
        removed.push(n);
        return;
      }
      next.push(n);
    });
    if (removed.length > 0) {
      _notifications = next;
      _updateBadge();
      _syncAttention();
      _saveDocuments();
      _serverMarkReadByWindow(session, windowIndex);
      if (_isOpen) _rerenderPanel();
    }
  }

  function _jumpToNotice(notice) {
    if (!notice) return;
    var sid = _noticeServerId(notice);
    var keepBlocking = _isBlockingNotice(notice) && _isLiveBlockingPane(sid, notice.paneId);
    if (!keepBlocking) {
      markRead(notice.id);
      if (!isPreview(notice) && !notice._ephemeral && !_isBlockingNotice(notice)) {
        if (_removeLocalById(notice.id)) {
          if (window.Api && typeof Api.post === 'function' && typeof Api.nodeUrl === 'function') {
            _sendServerDismiss(sid, [notice.id]);
          }
          _updateBadge();
          _syncAttention();
        }
      }
    }
    if (_isStaleAgentNotice(notice)) {
      if (window.AppShell && AppShell.toast) AppShell.toast('原窗格所属 tmux 已重启，无法跳转');
      return;
    }
    if (notice.paneId && window.Workbench && window.Workbench.selectPane) {
      window.Workbench.selectPane(notice.paneId);
    }
    var hasWindowIndex = notice.windowIndex !== '' && notice.windowIndex !== null && notice.windowIndex !== undefined;
    if (typeof navigate === 'function' && hasWindowIndex) {
      navigate('terminal', { currentSession: notice.session, currentWindow: notice.windowIndex, currentPane: notice.paneId || null });
    }
  }

  function openNativeTarget(payload) {
    if (!payload || typeof payload !== 'object') return Promise.resolve(false);
    var id = payload.id ? String(payload.id) : '';
    var existing = id ? _notifications.find(function (n) { return n.id === id; }) : null;
    if (existing && isPreview(existing)) {
      _closePanel();
      return Promise.resolve(_openPreview(existing)).then(function () { return true; });
    }
    if (existing && _isStaleAgentNotice(existing)) {
      markRead(existing.id);
      if (window.AppShell && AppShell.toast) AppShell.toast('原窗格所属 tmux 已重启，无法跳转');
      return Promise.resolve(true);
    }
    var serverId = String(
      payload.serverId
      || (existing && existing.serverId)
      || (window.Api && typeof window.Api.activeServerId === 'function' && window.Api.activeServerId())
      || 'local'
    );
    var sessionId = String(payload.sessionId || (existing && existing.sessionId) || '');
    var windowId = String(payload.windowId || (existing && existing.windowId) || '');
    var paneId = String(payload.paneId || (existing && existing.paneId) || '');
    var sessionName = String(payload.session || (existing && existing.session) || '');
    var windowIndex = payload.windowIndex !== undefined && payload.windowIndex !== null && payload.windowIndex !== ''
      ? String(payload.windowIndex)
      : (existing && existing.windowIndex !== undefined && existing.windowIndex !== null ? String(existing.windowIndex) : '');

    function acknowledgeNotice() {
      if (!id) return;
      if (existing) {
        markRead(id);
      } else if (typeof api !== 'undefined' && api && typeof api.post === 'function') {
        _serverMarkRead(id);
      }
      if (paneId) markReadByPane(paneId);
    }

    function resolveFromWorkspace(workspace) {
      var sessions = (workspace && Array.isArray(workspace.sessions)) ? workspace.sessions : [];
      var matchedSession = null;
      var matchedWindow = null;
      if (paneId) {
        for (var si = 0; si < sessions.length && !matchedWindow; si++) {
          var wins = sessions[si].windows || [];
          for (var wi = 0; wi < wins.length && !matchedWindow; wi++) {
            var panes = wins[wi].panes || [];
            for (var pi = 0; pi < panes.length; pi++) {
              if (panes[pi] && panes[pi].id === paneId) {
                matchedSession = sessions[si];
                matchedWindow = wins[wi];
                break;
              }
            }
          }
        }
      }
      if (!matchedWindow) {
        matchedSession = sessions.find(function (s) {
          return (sessionId && s.id === sessionId) || (sessionName && s.name === sessionName);
        }) || null;
        if (matchedSession) {
          matchedWindow = (matchedSession.windows || []).find(function (w) {
            return (windowId && w.id === windowId)
              || (windowIndex !== '' && String(w.index) === windowIndex);
          }) || null;
        }
      }
      if (matchedSession && matchedWindow) {
        sessionId = matchedSession.id;
        windowId = matchedWindow.id;
      }
    }

    function finishRoute() {
      if (window.Router && typeof window.Router.go === 'function' && sessionId && windowId) {
        acknowledgeNotice();
        _closePanel();
        if (window.AppShell && typeof AppShell.closeMobileWorkspaceSheet === 'function') {
          AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        }
        var params = { serverId: serverId, sessionId: sessionId, windowId: windowId };
        if (paneId) params.paneId = paneId;
        window.Router.go({ name: 'terminal', params: params });
        if (paneId && window.Workbench && typeof window.Workbench.selectPane === 'function') {
          window.Workbench.selectPane(paneId);
        }
        return true;
      }
      if (typeof navigate === 'function' && sessionName && windowIndex !== '') {
        acknowledgeNotice();
        _closePanel();
        navigate('terminal', { currentSession: sessionName, currentWindow: windowIndex, currentPane: paneId || null });
        return true;
      }
      return false;
    }

    if ((!sessionId || !windowId) && window.AppShell && typeof AppShell.workspace === 'function') {
      var workspace = AppShell.workspace(serverId);
      if (workspace) {
        resolveFromWorkspace(workspace);
        return Promise.resolve(finishRoute());
      }
      if (window.MsApp && typeof window.MsApp.refreshWorkspace === 'function') {
        return Promise.resolve(window.MsApp.refreshWorkspace(serverId, { shared: true }))
          .then(function (loaded) {
            resolveFromWorkspace(loaded || AppShell.workspace(serverId));
            return finishRoute();
          }, function () {
            return finishRoute();
          });
      }
    }
    return Promise.resolve(finishRoute());
  }

  function _prefillReply(notice, rawText) {
    var safeText = String(rawText || '').replace(/[\r\n]+/g, ' ').trim();
    if (!notice || !notice.paneId || !safeText) return Promise.resolve(false);
    if (_isStaleAgentNotice(notice)) {
      if (window.AppShell && AppShell.toast) AppShell.toast('原窗格已随 tmux 重启失效，已阻止写入');
      return Promise.resolve(false);
    }
    var serverId = notice.serverId || (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
    var workspace = window.AppShell && AppShell.workspace ? AppShell.workspace(serverId) : null;
    var serverInstance = notice.serverInstance || (workspace && workspace.instanceId) || '';
    var payload = { paneId: notice.paneId, text: safeText };
    if (serverInstance) payload.serverInstance = serverInstance;
    var url = window.Api && Api.nodeUrl ? Api.nodeUrl(serverId, '/api/agent-docs/reply') : '/api/agent-docs/reply';
    var headers = Object.assign({ 'Content-Type': 'application/json' }, window.Auth && Auth.headers ? Auth.headers() : {});
    return fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
    }).then(function (res) {
      if (!res.ok) throw new Error('填入失败');
      _jumpToNotice(notice);
      var targetLabel = _formatPaneLabel(notice) || notice.windowName || '窗格';
      if (window.AppShell && AppShell.toast) AppShell.toast('已填入 ' + targetLabel + '，请在终端按回车发送');
      return true;
    }).catch(function (err) {
      if (window.AppShell && AppShell.toast) AppShell.toast('填入失败：' + (err && err.message ? err.message : '未知错误'));
      return false;
    });
  }

  function _openPreview(notice) {
    var open = _documentOpeners[notice.id];
    if (!open && window.Blocks) open = notice.type === 'git' ? Blocks.openGitNotice : Blocks.openDocumentNotice;
    if (!open) return Promise.resolve(false);
    // View acknowledges the arrival batch, independently of whether its content
    // loads. Keep unread history for retry; later arrivals still get a reminder.
    if (notice.target) {
      _notifications.forEach(function (n) {
        if (!isPreview(n) || !n.target || n.serverId !== notice.serverId
          || n.target.instanceId !== notice.target.instanceId || n.target.windowId !== notice.target.windowId) return;
        n.reminderSeen = true;
        delete _attentionUntil[n.id];
      });
      _saveDocuments();
      if (window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
        && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
        window.DockSync.sendNoticeOp(notice.serverId, {
          type: 'dismiss-window',
          instanceId: notice.target.instanceId,
          windowId: notice.target.windowId,
        });
      }
      _syncAttention();
    }
    if (window.AppShell && AppShell.closeMobileWorkspaceSheet) AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
    try {
      var result = open(notice);
      if (!result || typeof result.then !== 'function') {
        if (notice.type !== 'git' && result !== false && document.visibilityState !== 'hidden' && _notifications.indexOf(notice) >= 0) markRead(notice.id);
        return Promise.resolve(result);
      }
      return result.then(function (result) {
        if (notice.type !== 'git' && result !== false && document.visibilityState !== 'hidden' && _notifications.indexOf(notice) >= 0) markRead(notice.id);
        return result;
      }, function () { return false; });
    } catch (_) { return Promise.resolve(false); }
  }

  function matchesPreview(n, view) {
    return n.type === view.type && n.path === view.path && (n.type !== 'git' || n.commit === view.commit)
      && n.target && [n.serverId, n.target.instanceId, n.target.windowId].join('\u0000') === view.contextKey;
  }

  /** Capture the arrivals a file read can acknowledge, including across tab changes. */
  function previewSnapshot(view) {
    return _documents.filter(function (n) { return matchesPreview(n, view); });
  }

  /** Called by the preview that is actually visible, never just by navigation. */
  function previewViewed(view) {
    if (!view || document.visibilityState === 'hidden') return;
    _documents.forEach(function (n) {
      if (!n.read && matchesPreview(n, view) && (!view.snapshot || view.snapshot.indexOf(n) >= 0)) markRead(n.id);
    });
  }

  function _dismissPreviewBatch(notice) {
    if (!notice) return;
    var changed = false;
    _notifications.forEach(function (n) {
      if (!isPreview(n)) return;
      if (notice.target && n.target) {
        if (n.serverId !== notice.serverId || n.target.instanceId !== notice.target.instanceId || n.target.windowId !== notice.target.windowId) return;
      } else if (n.id !== notice.id) {
        return;
      }
      if (!n.reminderSeen) changed = true;
      n.reminderSeen = true;
      delete _attentionUntil[n.id];
    });
    if (changed) {
      _saveDocuments();
      if (window.DockSync && typeof window.DockSync.sendNoticeOp === 'function'
        && !(window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote())) {
        window.DockSync.sendNoticeOp(notice.serverId, notice.target
          ? { type: 'dismiss-window', instanceId: notice.target.instanceId, windowId: notice.target.windowId }
          : { type: 'dismiss-window', id: notice.id });
      }
    }
    _syncAttention();
  }

  function _previewReminder(row, notices) {
    var notice = notices[0];
    var card = row.querySelector('.preview-window-notice');
    if (card && card.__notice === notice && card.dataset.count === String(notices.length)) return;
    if (card) card.remove();
    card = document.createElement('div');
    card.className = 'preview-window-notice';
    card.__notice = notice;
    card.dataset.noticeId = notice.id;
    card.dataset.count = String(notices.length);
    var label = document.createElement('span');
    label.className = 'preview-window-label';
    var labelText = notice.type === 'git'
      ? (notice.commit === 'WORKTREE' ? '工作区变更' : '提交 ' + String(notice.commit || '').slice(0, 8))
      : notice.path.split('/').pop();
    label.textContent = labelText + (notices.length > 1 ? ' · +' + (notices.length - 1) : '');
    label.title = notice.message || notice.path;
    var view = document.createElement('button');
    view.type = 'button'; view.className = 'preview-window-view'; view.textContent = '查看';
    view.setAttribute('aria-label', '查看' + (notice.type === 'git' ? '提交 ' + notice.commit : '文档 ' + notice.path.split('/').pop()));
    function openFromCard(event) {
      event.stopPropagation();
      view.disabled = true;
      _openPreview(notice).finally(function () { view.disabled = false; });
    }
    card.addEventListener('click', openFromCard);
    view.addEventListener('click', openFromCard);
    var dismiss = document.createElement('button');
    dismiss.type = 'button'; dismiss.className = 'preview-window-dismiss';
    dismiss.textContent = '×';
    dismiss.title = '关闭提醒';
    dismiss.setAttribute('aria-label', '关闭提醒');
    dismiss.addEventListener('click', function (event) {
      event.stopPropagation();
      _dismissPreviewBatch(notice);
    });
    card.append(label, view, dismiss);
    row.appendChild(card);
  }

  // Motion belongs to an arrival, not to the lifetime of an unread notice.
  // A sidebar rebuild must not start an old notice's animation again.
  function _syncAttention() {
    clearTimeout(_attentionTimer);
    _attentionTimer = null;
    var now = Date.now();
    Object.keys(_attentionUntil).forEach(function (id) { if (_attentionUntil[id] <= now) delete _attentionUntil[id]; });
    var context = window.FilePreview && FilePreview.blockDock && FilePreview.blockDock.context();
    var activeServer = window.Api && typeof Api.activeServerId === 'function' ? Api.activeServerId() : null;
    var eligiblePreviews = [];
    _notifications.forEach(function (n) {
      if (n.read || !isPreview(n) || n.reminderSeen || !n.target) return;
      if (activeServer && n.serverId !== activeServer) return;
      var target = n.target;
      var workspace = window.AppShell && AppShell.workspace ? AppShell.workspace(n.serverId) : null;
      if (workspace && workspace.instanceId && workspace.instanceId !== target.instanceId) return;
      var current = context === [n.serverId, target.instanceId, target.windowId].join('\u0000') && document.visibilityState !== 'hidden';
      if (current) {
        delete _attentionUntil[n.id];
        return;
      }
      eligiblePreviews.push({ notice: n, target: target, workspace: workspace });
    });

    var rowNotices = new Map();
    var pulseRows = new Set();
    if (eligiblePreviews.length > 0) {
      var windowRowsByKey = new Map();
      var sessionRowsByKey = new Map();
      document.querySelectorAll('.tree-window-row, .tree-session-row').forEach(function (row) {
        if (row.classList.contains('tree-window-row')) {
          var wk = (row.dataset.serverId || '') + '\u0000' + (row.dataset.window || '');
          var wlist = windowRowsByKey.get(wk);
          if (!wlist) { wlist = []; windowRowsByKey.set(wk, wlist); }
          wlist.push(row);
        } else {
          var sk = (row.dataset.serverId || '') + '\u0000' + (row.dataset.session || '');
          var slist = sessionRowsByKey.get(sk);
          if (!slist) { slist = []; sessionRowsByKey.set(sk, slist); }
          slist.push(row);
        }
      });
      eligiblePreviews.forEach(function (item) {
        var n = item.notice;
        var target = item.target;
        var workspace = item.workspace;
        var rows = windowRowsByKey.get(n.serverId + '\u0000' + target.windowId) || [];
        if (!rows.length) {
          var sessionId = target.sessionId;
          (workspace && workspace.sessions || []).forEach(function (session) {
            if ((session.windows || []).some(function (win) { return win.id === target.windowId; })) sessionId = session.id;
          });
          rows = sessionRowsByKey.get(n.serverId + '\u0000' + sessionId) || [];
        }
        rows.forEach(function (row) {
          if (!rowNotices.has(row)) rowNotices.set(row, []);
          rowNotices.get(row).push(n);
          if (_attentionUntil[n.id]) pulseRows.add(row);
        });
      });
    }

    document.querySelectorAll('.preview-window-notice, .notify-breathe, .has-preview-notice, .notify-unread').forEach(function (el) {
      if (el.classList.contains('preview-window-notice')) {
        if (!rowNotices.has(el.parentElement)) el.remove();
        return;
      }
      if (el.classList.contains('notify-unread')) el.classList.remove('notify-unread');
      if (el.classList.contains('notify-breathe') && !pulseRows.has(el)) el.classList.remove('notify-breathe');
      if (el.classList.contains('has-preview-notice') && !rowNotices.has(el)) el.classList.remove('has-preview-notice');
    });
    rowNotices.forEach(function (notices, row) {
      _previewReminder(row, notices);
      row.classList.add('has-preview-notice');
    });
    pulseRows.forEach(function (row) { row.classList.add('notify-breathe'); });
    var deadlines = Object.keys(_attentionUntil).map(function (id) { return _attentionUntil[id]; });
    if (deadlines.length) _attentionTimer = setTimeout(_syncAttention, Math.max(1, Math.min.apply(null, deadlines) - now));
  }

  function _workspaceTopology(serverId) {
    var workspace = window.AppShell && typeof AppShell.workspace === 'function'
      ? AppShell.workspace(serverId)
      : null;
    if (!workspace || !Array.isArray(workspace.sessions)) return null;
    if (workspace.sessions.length === 0 && workspace.complete !== true) return null;
    var panes = Object.create(null);
    var windows = Object.create(null);
    workspace.sessions.forEach(function (sess) {
      (sess && sess.windows || []).forEach(function (win) {
        if (win && win.id) windows[win.id] = true;
        (win && win.panes || []).forEach(function (pane) {
          if (pane && pane.id) panes[pane.id] = true;
        });
      });
    });
    return { panes: panes, windows: windows, instanceId: workspace.instanceId || '' };
  }

  function _reconcileWithAgentStatus(targetServerId, options) {
    var opts = options || {};
    var syncRemote = opts.syncRemote !== false;
    var topologyCache = Object.create(null);
    var removed = [];
    var next = [];

    _notifications.forEach(function (n) {
      if (isPreview(n)) {
        next.push(n);
        return;
      }
      var sid = _noticeServerId(n);
      if (targetServerId && sid !== targetServerId) {
        next.push(n);
        return;
      }
      if (_isStaleAgentNotice(n)) {
        delete _attentionUntil[n.id];
        removed.push(n);
        return;
      }

      if (!Object.prototype.hasOwnProperty.call(topologyCache, sid)) {
        topologyCache[sid] = _workspaceTopology(sid);
      }
      var wsInfo = topologyCache[sid];
      var snap = window.AgentStatus && typeof AgentStatus.getSnapshot === 'function'
        ? AgentStatus.getSnapshot(sid)
        : null;
      if (snap && snap.serverInstance && wsInfo && wsInfo.instanceId && snap.serverInstance !== wsInfo.instanceId) {
        snap = null;
      }
      var live = (n.paneId && window.AgentStatus && typeof AgentStatus.getPane === 'function')
        ? AgentStatus.getPane(sid, n.paneId)
        : null;
      var paneTrackKey = n.paneId ? (sid + '\u0000' + n.paneId) : '';
      if (live && paneTrackKey) {
        _seenAgentPanes[paneTrackKey] = true;
      }

      var shouldRemove = false;
      var blocking = _isBlockingNotice(n);
      var failure = _isFailureNotice(n);

      // Closed pane / window cleanup when workspace topology is known,
      // or when a previously tracked blocking pane disappeared from AgentStatus (agent exited / pane closed).
      if (!live) {
        if (wsInfo) {
          if (n.paneId && !wsInfo.panes[n.paneId]) shouldRemove = true;
          else if (!n.paneId && n.windowId && !wsInfo.windows[n.windowId]) shouldRemove = true;
        }
        if (!shouldRemove && blocking && snap && paneTrackKey && _seenAgentPanes[paneTrackKey]) {
          delete _seenAgentPanes[paneTrackKey];
          shouldRemove = true;
        }
      }

      if (!shouldRemove && live) {
        if (live.status === 'working' || live.dismissed) {
          shouldRemove = true;
        } else if (blocking) {
          if (live.status !== 'permission') shouldRemove = true;
        } else if (failure) {
          if (live.status !== 'failed') shouldRemove = true;
        } else {
          if (live.status === 'done' && !live.unread) shouldRemove = true;
          else if (live.status === 'idle' && Number(live.updatedAt || 0) > 0 && Number(live.updatedAt) >= Number(n.timestamp || 0)) {
            shouldRemove = true;
          }
        }
      } else if (!shouldRemove && !n.paneId && n.windowId && snap && snap.windows && snap.windows[n.windowId]) {
        var wEntry = snap.windows[n.windowId];
        if (blocking && wEntry.status !== 'permission') shouldRemove = true;
        else if (!blocking && (wEntry.status === 'working' || (wEntry.status === 'done' && !wEntry.unread))) shouldRemove = true;
      }

      if (shouldRemove) {
        delete _attentionUntil[n.id];
        removed.push(n);
      } else {
        next.push(n);
      }
    });

    if (removed.length > 0) {
      _notifications = next;
      if (syncRemote) _scheduleFallbackRemoteSync(removed);
      return true;
    }
    return false;
  }

  document.addEventListener('visibilitychange', _syncAttention);
  window.addEventListener('unload', _clearAllPendingRemoteSync);
  window.addEventListener('agent-status-changed', function () {
    if (!window.AgentStatus || typeof AgentStatus.getPane !== 'function') return;
    _reconcileWithAgentStatus(null, { syncRemote: true });
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  });

  function syncServerPreviews(serverId, serverNotices) {
    if (!serverId || !Array.isArray(serverNotices)) return;
    var normalized = [];
    var seen = Object.create(null);
    serverNotices.forEach(function (raw) {
      if (!raw || !isPreview(raw) || typeof raw.path !== 'string') return;
      var entry = Object.assign({}, raw, { serverId: serverId });
      if (entry.target && typeof entry.target === 'object') {
        entry.target = Object.assign({}, entry.target, { serverId: serverId });
      }
      var key = previewKey(entry);
      if (seen[key]) return;
      seen[key] = true;
      normalized.push(entry);
    });
    _documents = normalized
      .concat(_documents.filter(function (n) { return (n.serverId || 'local') !== serverId; }))
      .sort(function (a, b) { return b.timestamp - a.timestamp; })
      .slice(0, 50);
    _notifications = _notifications.filter(function (n) { return !isPreview(n); }).concat(_documents)
      .sort(function (a, b) { return b.timestamp - a.timestamp; });
    _saveDocuments();
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  }

  function reloadLocalPreviews() {
    try {
      var savedDocuments = JSON.parse(window.localStorage.getItem(DOCUMENT_KEY) || '[]');
      var seen = Object.create(null);
      if (Array.isArray(savedDocuments)) {
        _documents = savedDocuments.filter(function (n) {
          if (!n || !isPreview(n) || typeof n.id !== 'string' || typeof n.path !== 'string') return false;
          var key = previewKey(n);
          if (seen[key]) return false;
          seen[key] = true;
          return true;
        }).slice(0, 50);
      }
    } catch (_) {}
    _notifications = _notifications.filter(function (n) { return !isPreview(n); }).concat(_documents)
      .sort(function (a, b) { return b.timestamp - a.timestamp; });
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  }

  function forgetServerPreviews(serverId) {
    if (!serverId) return;
    _documents = _documents.filter(function (n) { return (n.serverId || 'local') !== serverId; });
    _notifications = _notifications.filter(function (n) { return !isPreview(n); }).concat(_documents)
      .sort(function (a, b) { return b.timestamp - a.timestamp; });
    _saveDocuments();
    _updateBadge();
    _syncAttention();
    if (_isOpen) _rerenderPanel();
  }

  return {
    addDocument: addDocument,
    addPreview: addDocument,
    previewSnapshot: previewSnapshot,
    previewViewed: previewViewed,
    markRead: markRead,
    markReadByPane: markReadByPane,
    _markReadByWindow: markReadByWindow,
    clearAll: clearAll,
    unreadCount: unreadCount,
    needsYou: needsYou,
    prefillReply: _prefillReply,
    openNativeTarget: openNativeTarget,
    render: render,
    close: _closePanel,
    updateBadge: _updateBadge,
    handleServerPush: handleServerPush,
    reconcile: function (serverId, opts) {
      var changed = _reconcileWithAgentStatus(serverId || null, opts);
      if (changed) {
        _updateBadge();
        _syncAttention();
        if (_isOpen) _rerenderPanel();
      }
      return changed;
    },
    syncServerPreviews: syncServerPreviews,
    reloadLocalPreviews: reloadLocalPreviews,
    forgetServerPreviews: forgetServerPreviews,
    refresh: _fetchAll,
    syncAttention: _syncAttention,
  };
})();
