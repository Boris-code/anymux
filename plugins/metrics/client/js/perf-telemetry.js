(function (global) {
  'use strict';

  var MODE_KEY = 'anymux.perf.mode';
  var VALID_MODES = {
    standard: true,
    single: true,
    'hot-only': true,
    off: true,
  };
  var TONE_RANK = { cool: 0, warn: 1, hot: 2 };
  var TONE_CLASSES = ['is-cool', 'is-warn', 'is-hot'];
  var PERF_SELECTOR = '[data-perf-host], [data-perf-win], [data-perf-radar-win], [data-perf-pane], [data-perf-group]';

  var _snapshots = new Map();
  var _mode = readStoredMode();
  var _explicitServerId = null;
  var _apiServerAtNotify = null;

  var _rafPending = false;
  var _rafId = null;
  var _pendingRoot = null;
  var _dirtyDuringDrag = false;
  var _deferredRoot = null;
  var _dragObserver = null;

  var _patchListeners = new Set();
  var _snapshotListeners = new Set();
  var _modeListeners = new Set();

  function clampNonNeg(value) {
    var n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function finiteOrNull(value) {
    if (value == null || value === '') return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function readStoredMode() {
    try {
      var ls = global.localStorage;
      if (ls && typeof ls.getItem === 'function') {
        var stored = ls.getItem(MODE_KEY);
        if (stored && VALID_MODES[stored]) return stored;
      }
    } catch (_e) {
      // Ignore storage access restrictions.
    }
    return 'standard';
  }

  function writeStoredMode(mode) {
    try {
      var ls = global.localStorage;
      if (ls && typeof ls.setItem === 'function') {
        ls.setItem(MODE_KEY, mode);
      }
    } catch (_e) {
      // Ignore storage access restrictions.
    }
  }

  function isDocumentHidden() {
    var doc = global.document;
    if (!doc) return false;
    if (doc.visibilityState === 'hidden') return true;
    if (doc.visibilityState === 'visible') {
      return Object.prototype.hasOwnProperty.call(doc, 'hidden') ? doc.hidden === true : false;
    }
    if (doc.hidden !== true) return false;
    if (doc.visibilityState !== 'prerender') return true;
    return Object.prototype.hasOwnProperty.call(doc, 'hidden');
  }

  function getStatusSocket() {
    if (global.StatusSocket && typeof global.StatusSocket.send === 'function') {
      return global.StatusSocket;
    }
    if (global.statusSocket && typeof global.statusSocket.send === 'function') {
      return global.statusSocket;
    }
    return null;
  }

  function sendSubscription() {
    var sock = getStatusSocket();
    if (!sock) return;
    sock.send({
      type: 'perf-sub',
      active: _mode !== 'off',
      hidden: isDocumentHidden(),
    });
  }

  function readApiActiveServerId() {
    var api = global.Api;
    if (api && typeof api.activeServerId === 'function') {
      return api.activeServerId() || 'local';
    }
    return null;
  }

  /** Resolves the currently active serverId without leaking local onto remote nodes. */
  function getActiveServerId() {
    var apiSid = readApiActiveServerId();
    if (_explicitServerId !== null) {
      if (apiSid !== null && apiSid !== _apiServerAtNotify) {
        _explicitServerId = null;
        _apiServerAtNotify = null;
        return apiSid;
      }
      return _explicitServerId;
    }
    return apiSid || 'local';
  }

  function isNodeUnavailable(sid) {
    if (!sid || sid === 'local') return false;
    var shell = global.AppShell;
    if (shell && typeof shell.health === 'function') {
      var health = shell.health(sid);
      if (health && health.node && health.node.installed === false) return true;
    }
    return false;
  }

  /** Format memory in MB using `<1M` / integer `M` / 1-decimal `G` grammar. */
  function formatMem(mb) {
    var val = clampNonNeg(mb);
    if (val < 1) return '<1M';
    if (val < 1024) return Math.round(val) + 'M';
    return (val / 1024).toFixed(1) + 'G';
  }

  /** Format CPU percentage rounded to integer `%`. */
  function formatCpu(cpu) {
    return Math.round(clampNonNeg(cpu)) + '%';
  }

  function pickTier(value, warnAt, hotAt) {
    if (value >= hotAt) return 'hot';
    if (value >= warnAt) return 'warn';
    return 'cool';
  }

  /** Compute `{ cpuTone, memTone, overallTone }` for `'host' | 'window' | 'pane' | 'group'`. */
  function toneFor(kind, stats) {
    var s = stats || {};
    var cpu = clampNonNeg(s.cpu);
    var rawMemMB = finiteOrNull(s.memMB);
    var memMB = rawMemMB !== null ? clampNonNeg(rawMemMB) : clampNonNeg(s.memUsedMB);
    var memTotalMB = clampNonNeg(s.memTotalMB);

    var cpuTone;
    var memTone;

    if (kind === 'host') {
      cpuTone = pickTier(cpu, 60, 80);
      var rawMemPct = finiteOrNull(s.memPct);
      var memPct = rawMemPct !== null
        ? clampNonNeg(rawMemPct)
        : (memTotalMB > 0 ? (memMB / memTotalMB) * 100 : 0);
      memTone = pickTier(memPct, 75, 88);
    } else if (kind === 'window') {
      cpuTone = pickTier(cpu, 80, 180);
      var warnMB = Math.max(2048, memTotalMB * 0.05);
      var hotMB = Math.max(4096, memTotalMB * 0.08);
      memTone = pickTier(memMB, warnMB, hotMB);
    } else {
      cpuTone = pickTier(cpu, 50, 100);
      memTone = pickTier(memMB, 1024, 2048);
    }

    var overallTone = TONE_RANK[cpuTone] >= TONE_RANK[memTone] ? cpuTone : memTone;
    return {
      cpuTone: cpuTone,
      memTone: memTone,
      overallTone: overallTone,
    };
  }

  /** Produce display parts and tone metadata for a telemetry metric surface. */
  function formatMetricParts(kind, stats, opts) {
    if (!stats || typeof stats !== 'object') {
      return {
        visible: false,
        cpuText: '',
        memText: '',
        cpuTone: 'cool',
        memTone: 'cool',
        overallTone: 'cool',
        primary: 'mem',
      };
    }

    var o = opts || {};
    var mode = o.mode && VALID_MODES[o.mode] ? o.mode : _mode;
    var cpu = clampNonNeg(stats.cpu);
    var rawMemMB = finiteOrNull(stats.memMB);
    var memMB = rawMemMB !== null ? clampNonNeg(rawMemMB) : clampNonNeg(stats.memUsedMB);
    var rawOptTotal = finiteOrNull(o.memTotalMB);
    var memTotalMB = rawOptTotal !== null ? clampNonNeg(rawOptTotal) : clampNonNeg(stats.memTotalMB);

    var tones = toneFor(kind, {
      cpu: cpu,
      memMB: memMB,
      memTotalMB: memTotalMB,
      memPct: stats.memPct,
    });

    var cpuRank = TONE_RANK[tones.cpuTone];
    var memRank = TONE_RANK[tones.memTone];
    var cpuDominant = (cpuRank > memRank) || (cpuRank > 0 && cpuRank === memRank) || (cpu >= 50 && memRank === 0);
    var primary = cpuDominant ? 'cpu' : 'mem';

    if (mode === 'off' || (mode === 'hot-only' && tones.overallTone === 'cool')) {
      return {
        visible: false,
        cpuText: '',
        memText: '',
        cpuTone: tones.cpuTone,
        memTone: tones.memTone,
        overallTone: tones.overallTone,
        primary: primary,
      };
    }

    var useSingle = mode === 'single' || Boolean(o.singleOnly);
    var cpuText = '';
    var memText = '';

    if (useSingle) {
      if (cpuDominant) {
        cpuText = formatCpu(cpu);
        if (o.forbidBarePercent) {
          memText = formatMem(memMB);
        }
      } else {
        memText = formatMem(memMB);
      }
    } else if (kind === 'host' || cpu >= 5) {
      cpuText = formatCpu(cpu);
      memText = formatMem(memMB);
    } else {
      memText = formatMem(memMB);
    }

    return {
      visible: true,
      cpuText: cpuText,
      memText: memText,
      cpuTone: tones.cpuTone,
      memTone: tones.memTone,
      overallTone: tones.overallTone,
      primary: primary,
    };
  }

  function setSnapshot(serverId, frame) {
    var sid = String(serverId || getActiveServerId() || 'local');
    if (!frame || typeof frame !== 'object') {
      _snapshots.delete(sid);
      notifyListeners(_snapshotListeners, sid, null);
      schedulePatch();
      return;
    }

    var available = frame.available !== false;
    var normalized = available
      ? {
          available: true,
          ts: Number(frame.ts) || Date.now(),
          serverInstance: String(frame.serverInstance || ''),
          host: frame.host && typeof frame.host === 'object' ? frame.host : null,
          windows: frame.windows && typeof frame.windows === 'object' ? frame.windows : {},
          panes: frame.panes && typeof frame.panes === 'object' ? frame.panes : {},
        }
      : {
          available: false,
          ts: Number(frame.ts) || Date.now(),
          serverInstance: String(frame.serverInstance || ''),
          host: null,
          windows: {},
          panes: {},
        };

    _snapshots.set(sid, normalized);
    notifyListeners(_snapshotListeners, sid, normalized);
    schedulePatch();
  }

  function getSnapshot(serverId) {
    var sid = String(serverId || getActiveServerId() || 'local');
    if (isNodeUnavailable(sid)) return null;
    return _snapshots.get(sid) || null;
  }

  function getHost(serverId) {
    var snap = getSnapshot(serverId);
    if (!snap || !snap.available || !snap.host) return null;
    return snap.host;
  }

  function getWindow(serverId, windowId) {
    if (!windowId) return null;
    var snap = getSnapshot(serverId);
    if (!snap || !snap.available || !snap.windows) return null;
    return snap.windows[windowId] || null;
  }

  function getPane(serverId, paneId) {
    if (!paneId) return null;
    var snap = getSnapshot(serverId);
    if (!snap || !snap.available || !snap.panes) return null;
    return snap.panes[paneId] || null;
  }

  function parsePaneIdList(paneIds) {
    var rawList = Array.isArray(paneIds)
      ? paneIds
      : String(paneIds || '').split(',');
    var seen = Object.create(null);
    var result = [];
    for (var i = 0; i < rawList.length; i += 1) {
      var id = String(rawList[i] || '').trim();
      if (!id || seen[id]) continue;
      seen[id] = true;
      result.push(id);
    }
    return result;
  }

  /** Aggregate CPU, memory, procs, and orphanCount across unique paneIds. */
  function getGroup(serverId, paneIds) {
    var ids = parsePaneIdList(paneIds);
    if (ids.length === 0) return null;
    var snap = getSnapshot(serverId);
    if (!snap || !snap.available || !snap.panes) return null;

    var matched = 0;
    var cpu = 0;
    var memMB = 0;
    var procs = 0;
    var orphanCount = 0;

    for (var i = 0; i < ids.length; i += 1) {
      var entry = snap.panes[ids[i]];
      if (!entry) continue;
      matched += 1;
      cpu += clampNonNeg(entry.cpu);
      memMB += clampNonNeg(entry.memMB);
      procs += clampNonNeg(entry.procs);
      orphanCount += clampNonNeg(entry.orphanCount);
    }

    if (matched === 0) return null;
    return {
      cpu: Math.round(cpu * 10) / 10,
      memMB: Math.round(memMB),
      procs: Math.round(procs),
      orphanCount: Math.round(orphanCount),
      paneIds: ids,
    };
  }

  function getMode() {
    return _mode;
  }

  function setMode(mode) {
    var next = String(mode || '');
    if (!VALID_MODES[next]) return _mode;
    _mode = next;
    writeStoredMode(next);
    sendSubscription();
    notifyListeners(_modeListeners, next);
    schedulePatch();
    return _mode;
  }

  function notifyServerChange(serverId) {
    var apiSid = readApiActiveServerId();
    if (serverId) {
      _explicitServerId = String(serverId);
      _apiServerAtNotify = apiSid;
    } else {
      _explicitServerId = null;
      _apiServerAtNotify = null;
    }
    sendSubscription();
    schedulePatch();
  }

  function onStatusConnect(_serverId) {
    sendSubscription();
    schedulePatch();
  }

  function isWorkplaneDragging() {
    var doc = global.document;
    return Boolean(doc && doc.body && doc.body.classList && doc.body.classList.contains('is-workplane-dragging'));
  }

  function _disconnectDragObserver() {
    if (_dragObserver) {
      _dragObserver.disconnect();
      _dragObserver = null;
    }
  }

  function _ensureDragObserver() {
    if (_dragObserver) return;
    var doc = global.document;
    var MO = global.MutationObserver;
    if (!doc || !doc.body || typeof MO !== 'function') return;
    _dragObserver = new MO(function () {
      if (isWorkplaneDragging()) return;
      _disconnectDragObserver();
      if (_dirtyDuringDrag) {
        schedulePatch(_deferredRoot || doc);
      }
    });
    _dragObserver.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
  }

  function resolveNodeServer(el) {
    if (el.dataset && el.dataset.perfServer) return el.dataset.perfServer;
    if (typeof el.closest === 'function') {
      var perfHost = el.closest('[data-perf-server]');
      if (perfHost && perfHost.dataset && perfHost.dataset.perfServer) {
        return perfHost.dataset.perfServer;
      }
      var serverHost = el.closest('[data-server-id]');
      if (serverHost && serverHost.dataset && serverHost.dataset.serverId) {
        return serverHost.dataset.serverId;
      }
    }
    return getActiveServerId();
  }

  function shouldForbidBarePercent(el, variant) {
    if (el.dataset && el.dataset.perfForbidBarePercent === '1') return true;
    if (variant !== 'chip') return false;
    var container = typeof el.closest === 'function'
      ? el.closest('.seam-wing-meta-right, .seam-wing-compact-telemetry')
      : null;
    if (!container) container = el.parentElement;
    if (!container || typeof container.querySelector !== 'function') return false;
    var ctxChip = container.querySelector('.seam-ctx-chip');
    return Boolean(ctxChip && !ctxChip.hidden);
  }

  function applyToneClass(el, tone) {
    var targetClass = tone ? ('is-' + tone) : '';
    for (var i = 0; i < TONE_CLASSES.length; i += 1) {
      var cls = TONE_CLASSES[i];
      if (cls === targetClass) {
        if (!el.classList.contains(cls)) el.classList.add(cls);
      } else if (el.classList.contains(cls)) {
        el.classList.remove(cls);
      }
    }
  }

  function clearMetricContent(el) {
    var valEl = el.querySelector ? el.querySelector('.perf-val') : null;
    if (valEl) {
      if (valEl.childNodes.length > 0) valEl.textContent = '';
      return;
    }
    var hasIco = Boolean(el.querySelector && el.querySelector('.perf-ico'));
    if (!hasIco && el.childNodes.length > 0) {
      el.textContent = '';
    }
  }

  function getMetricTarget(el) {
    var doc = global.document;
    var hasIco = Boolean(el.querySelector && el.querySelector('.perf-ico'));
    var valEl = el.querySelector ? el.querySelector('.perf-val') : null;
    if (hasIco && !valEl && doc) {
      valEl = doc.createElement('span');
      valEl.className = 'perf-val';
      el.appendChild(valEl);
    }
    return valEl || el;
  }

  function makeSpan(doc, className, text, ariaHidden) {
    var span = doc.createElement('span');
    span.className = className;
    span.textContent = text;
    if (ariaHidden) span.setAttribute('aria-hidden', 'true');
    return span;
  }

  function renderMetricSpans(target, parts) {
    var doc = global.document;
    if (!doc) return;
    var children = [];
    if (parts.cpuText && parts.memText) {
      var cpuClass = 'perf-cpu'
        + (parts.cpuTone !== 'cool' ? ' is-' + parts.cpuTone : '')
        + (parts.primary !== 'cpu' ? ' perf-sec' : '');
      var memClass = 'perf-mem'
        + (parts.memTone !== 'cool' ? ' is-' + parts.memTone : '')
        + (parts.primary !== 'mem' ? ' perf-sec' : '');
      children.push(
        makeSpan(doc, cpuClass, parts.cpuText, false),
        makeSpan(doc, 'perf-sep perf-sec', '\u00b7', true),
        makeSpan(doc, memClass, parts.memText, false),
      );
    } else if (parts.cpuText) {
      children.push(
        makeSpan(doc, 'perf-cpu' + (parts.cpuTone !== 'cool' ? ' is-' + parts.cpuTone : ''), parts.cpuText, false),
      );
    } else if (parts.memText) {
      children.push(
        makeSpan(doc, 'perf-mem' + (parts.memTone !== 'cool' ? ' is-' + parts.memTone : ''), parts.memText, false),
      );
    }

    if (typeof target.replaceChildren === 'function') {
      target.replaceChildren.apply(target, children);
    } else {
      target.textContent = '';
      for (var i = 0; i < children.length; i += 1) {
        target.appendChild(children[i]);
      }
    }
  }

  function resolveElementSpec(el) {
    var ds = el.dataset || {};
    var sid = resolveNodeServer(el);

    if ('perfRadarWin' in ds) {
      var rWinId = ds.perfRadarWin;
      var rSnap = getSnapshot(sid);
      var rStats = (rSnap && rSnap.available && rSnap.windows && rWinId) ? rSnap.windows[rWinId] : null;
      var rMemTotal = (rSnap && rSnap.host && rSnap.host.memTotalMB) || 0;
      if (_mode === 'off' || !rStats) {
        return { classOnly: true, visible: false, tone: null, key: 'r:h' };
      }
      var rTones = toneFor('window', { cpu: rStats.cpu, memMB: rStats.memMB, memTotalMB: rMemTotal });
      var rVisible = rTones.overallTone === 'warn' || rTones.overallTone === 'hot';
      return {
        classOnly: true,
        visible: rVisible,
        tone: rVisible ? rTones.overallTone : null,
        key: rVisible ? ('r:v:' + rTones.overallTone) : 'r:h',
      };
    }

    var kind = '';
    var stats = null;
    var memTotalMB = 0;
    var variant = ds.perfVariant || '';
    var singleOnly = variant === 'inline' || ds.perfSingle === '1';

    if ('perfHost' in ds) {
      kind = 'host';
      stats = getHost(sid);
    } else if ('perfWin' in ds) {
      kind = 'window';
      var winId = ds.perfWin || '';
      var wSnap = getSnapshot(sid);
      stats = (wSnap && wSnap.available && wSnap.windows && winId) ? wSnap.windows[winId] : null;
      memTotalMB = (wSnap && wSnap.host && wSnap.host.memTotalMB) || 0;
      if (ds.perfHasPills === '1') singleOnly = true;
    } else if ('perfPane' in ds) {
      kind = 'pane';
      stats = getPane(sid, ds.perfPane || '');
    } else if ('perfGroup' in ds) {
      kind = 'group';
      stats = getGroup(sid, ds.perfGroup || '');
    }

    if (variant === 'edge') {
      if (_mode === 'off' || !stats) {
        return { classOnly: true, preserveVisibility: true, visible: false, tone: null, key: 'e:h' };
      }
      var eTones = toneFor(kind, {
        cpu: stats.cpu,
        memMB: stats.memMB,
        memUsedMB: stats.memUsedMB,
        memPct: stats.memPct,
        memTotalMB: memTotalMB > 0 ? memTotalMB : stats.memTotalMB,
      });
      var eActive = !(_mode === 'hot-only' && eTones.overallTone === 'cool');
      return {
        classOnly: true,
        preserveVisibility: true,
        visible: eActive,
        tone: eActive ? eTones.overallTone : null,
        key: eActive ? ('e:v:' + eTones.overallTone) : 'e:h',
      };
    }

    var forbidBare = shouldForbidBarePercent(el, variant);
    var parts = formatMetricParts(kind, stats, {
      mode: _mode,
      singleOnly: singleOnly,
      forbidBarePercent: forbidBare,
      memTotalMB: memTotalMB > 0 ? memTotalMB : undefined,
    });

    if (!parts.visible) {
      return { classOnly: false, parts: parts, key: 'm:h' };
    }

    var hasIco = Boolean(el.querySelector && el.querySelector('.perf-ico'));
    var key = [
      'm:v',
      hasIco ? '1' : '0',
      parts.overallTone,
      parts.cpuText,
      parts.cpuTone,
      parts.memText,
      parts.memTone,
      parts.primary,
    ].join('|');

    return { classOnly: false, parts: parts, key: key };
  }

  function patchElement(el) {
    var spec = resolveElementSpec(el);
    if (el._perfKey === spec.key) return;

    if (spec.classOnly) {
      if (!spec.preserveVisibility) {
        if (spec.visible) {
          if (el.hidden) el.hidden = false;
        } else if (!el.hidden) {
          el.hidden = true;
        }
      }
      applyToneClass(el, spec.visible ? spec.tone : null);
      el._perfKey = spec.key;
      return;
    }

    var parts = spec.parts;
    if (!parts.visible) {
      if (!el.hidden) el.hidden = true;
      applyToneClass(el, null);
      clearMetricContent(el);
      el._perfKey = spec.key;
      return;
    }

    if (el.hidden) el.hidden = false;
    applyToneClass(el, parts.overallTone);
    renderMetricSpans(getMetricTarget(el), parts);
    el._perfKey = spec.key;
  }

  function collectPerfNodes(root) {
    var nodes = [];
    var doc = global.document;
    var target = root || doc;
    if (!target) return nodes;
    if (target !== doc && typeof target.matches === 'function' && target.matches(PERF_SELECTOR)) {
      nodes.push(target);
    }
    if (typeof target.querySelectorAll === 'function') {
      var list = target.querySelectorAll(PERF_SELECTOR);
      for (var i = 0; i < list.length; i += 1) {
        nodes.push(list[i]);
      }
    }
    return nodes;
  }

  function _patchRoot(root) {
    var nodes = collectPerfNodes(root);
    for (var i = 0; i < nodes.length; i += 1) {
      patchElement(nodes[i]);
    }
    notifyListeners(_patchListeners, {
      root: root || global.document,
      serverId: getActiveServerId(),
      mode: _mode,
    });
  }

  /** Batch all `[data-perf-*]` DOM mutations into a single animation frame. */
  function schedulePatch(root) {
    var doc = global.document;
    if (!doc) return;
    var target = root || doc;

    if (_pendingRoot === null) {
      _pendingRoot = target;
    } else if (_pendingRoot !== target) {
      _pendingRoot = doc;
    }

    if (isWorkplaneDragging()) {
      _dirtyDuringDrag = true;
      _deferredRoot = (_deferredRoot && _deferredRoot !== target) ? doc : target;
      _ensureDragObserver();
      return;
    }

    if (_dirtyDuringDrag && _deferredRoot) {
      _pendingRoot = (_pendingRoot !== _deferredRoot) ? doc : _deferredRoot;
      _deferredRoot = null;
      _dirtyDuringDrag = false;
      _disconnectDragObserver();
    }

    if (_rafPending) return;
    _rafPending = true;

    var raf = typeof global.requestAnimationFrame === 'function'
      ? global.requestAnimationFrame
      : function (cb) { return global.setTimeout(cb, 16); };

    _rafId = raf(function () {
      _rafPending = false;
      _rafId = null;
      var patchTarget = _pendingRoot || doc;
      _pendingRoot = null;

      if (isWorkplaneDragging()) {
        _dirtyDuringDrag = true;
        _deferredRoot = (_deferredRoot && _deferredRoot !== patchTarget) ? doc : patchTarget;
        _ensureDragObserver();
        return;
      }

      _dirtyDuringDrag = false;
      _deferredRoot = null;
      _disconnectDragObserver();
      _patchRoot(patchTarget);
    });
  }

  function addListener(set, fn) {
    if (typeof fn !== 'function') return function () {};
    set.add(fn);
    return function () {
      set.delete(fn);
    };
  }

  function notifyListeners(set, arg1, arg2) {
    set.forEach(function (fn) {
      try {
        fn(arg1, arg2);
      } catch (_e) {
        // Keep telemetry patching isolated from subscriber errors.
      }
    });
  }

  function onVisibilityChange() {
    sendSubscription();
    if (!isDocumentHidden()) {
      schedulePatch();
    }
  }

  function onTerminalTargetServer(ev) {
    var detail = ev && ev.detail;
    notifyServerChange(detail && detail.serverId ? detail.serverId : null);
  }

  if (global.document && typeof global.document.addEventListener === 'function') {
    global.document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('terminal-target-server', onTerminalTargetServer);
  }

  var PerfTelemetry = {
    MODE_KEY: MODE_KEY,
    setSnapshot: setSnapshot,
    getSnapshot: getSnapshot,
    getHost: getHost,
    getWindow: getWindow,
    getPane: getPane,
    getGroup: getGroup,
    getMode: getMode,
    setMode: setMode,
    formatMem: formatMem,
    formatCpu: formatCpu,
    toneFor: toneFor,
    formatMetricParts: formatMetricParts,
    schedulePatch: schedulePatch,
    notifyServerChange: notifyServerChange,
    onStatusConnect: onStatusConnect,
    getActiveServerId: getActiveServerId,
    onPatch: function (fn) { return addListener(_patchListeners, fn); },
    onSnapshot: function (fn) { return addListener(_snapshotListeners, fn); },
    onModeChange: function (fn) { return addListener(_modeListeners, fn); },
    _reset: function () {
      _snapshots.clear();
      _mode = readStoredMode();
      _explicitServerId = null;
      _apiServerAtNotify = null;
      _pendingRoot = null;
      _dirtyDuringDrag = false;
      _deferredRoot = null;
      _disconnectDragObserver();
      if (_rafPending && _rafId !== null) {
        if (typeof global.cancelAnimationFrame === 'function') {
          try { global.cancelAnimationFrame(_rafId); } catch (_e) {}
        } else if (typeof global.clearTimeout === 'function') {
          global.clearTimeout(_rafId);
        }
      }
      _rafPending = false;
      _rafId = null;
    },
  };

  global.PerfTelemetry = PerfTelemetry;
})(typeof window !== 'undefined' ? window : globalThis);
