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

  var TIER_LABELS = {
    ppid: 'PPID树',
    tty: 'TTY',
    pgid: 'PGID',
    env: 'ENV',
  };
  var MODE_OPTIONS = [
    { id: 'standard', label: '常规双值' },
    { id: 'single', label: '极简单值' },
    { id: 'hot-only', label: '仅异常' },
  ];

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

  var _popoverState = null;
  var _popoverToken = 0;
  var _inflightDrilldown = new Map();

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
    var slots = global.PanelSlots;
    if (slots && typeof slots.hasPlugin === 'function' && slots.hasPlugin('metrics', sid) === false) {
      return true;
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

    if (mode === 'off' || (mode === 'hot-only' && kind !== 'host' && tones.overallTone === 'cool')) {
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
      if (_popoverState && _popoverState.serverId === sid) {
        refreshOpenPopover();
      }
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
    if (_popoverState && _popoverState.serverId === sid) {
      refreshOpenPopover();
    }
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

  function syncHostModeButtons(pop) {
    if (!pop) return;
    var btns = pop.querySelectorAll('[data-perf-mode]');
    for (var i = 0; i < btns.length; i += 1) {
      var active = btns[i].getAttribute('data-perf-mode') === _mode;
      btns[i].classList.toggle('is-active', active);
      btns[i].setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function setMode(mode) {
    var next = String(mode || '');
    if (!VALID_MODES[next]) return _mode;
    var prev = _mode;
    _mode = next;
    writeStoredMode(next);
    sendSubscription();
    if (next === 'off') {
      closePopover();
    } else if (_popoverState && _popoverState.kind === 'host') {
      if (prev === 'off') {
        refreshOpenPopover();
      } else {
        syncHostModeButtons(_popoverState.el);
      }
    }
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
    if (_popoverState && _popoverState.serverId !== getActiveServerId()) {
      closePopover();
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
    var singleOnly = ds.perfSingle === '1';

    if ('perfHost' in ds) {
      kind = 'host';
      if (_mode === 'off') {
        var rawHostSnap = _snapshots.get(sid) || null;
        if (!isNodeUnavailable(sid) && (!rawHostSnap || rawHostSnap.available !== false)) {
          return { hostOff: true, key: 'h:off' };
        }
        return { classOnly: false, parts: { visible: false }, key: 'm:h' };
      }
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
    var isHostEl = Boolean(el.dataset && 'perfHost' in el.dataset);

    if (spec.hostOff) {
      if (el.hidden) el.hidden = false;
      applyToneClass(el, null);
      if (!el.classList.contains('is-off')) el.classList.add('is-off');
      clearMetricContent(el);
      el.title = '终端性能显示已关闭 · 点击重新开启';
      el.setAttribute('aria-label', '终端性能显示已关闭，点击重新开启');
      el._perfKey = spec.key;
      return;
    }

    if (isHostEl && el.classList.contains('is-off')) {
      el.classList.remove('is-off');
      el.title = '主机性能详情';
      el.setAttribute('aria-label', '主机性能详情');
    }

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

  function createPulseSvg(doc) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', 'M1.5 8h3l2-5 3 10 2-5h3');
    svg.appendChild(path);
    return svg;
  }

  function buildHostChip(doc, isMobile) {
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = isMobile ? 'topbar-perf-chip is-mobile' : 'topbar-perf-chip';
    btn.setAttribute('data-perf-host', '1');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', '主机性能详情');
    btn.title = '主机性能详情';
    btn.hidden = true;

    var ico = doc.createElement('span');
    ico.className = 'perf-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.appendChild(createPulseSvg(doc));

    var val = doc.createElement('span');
    val.className = 'perf-val';

    btn.appendChild(ico);
    btn.appendChild(val);
    return btn;
  }

  /** Mount topbar & mobile host performance chips idempotently outside #ms-top-actions. */
  function mountHostChips(targetDoc) {
    var doc = targetDoc || global.document;
    if (!doc) return;
    var mounted = false;

    var topbar = typeof doc.getElementById === 'function' ? doc.getElementById('ms-topbar') : null;
    if (topbar && !topbar.querySelector('.topbar-perf-chip[data-perf-host]')) {
      var chip = buildHostChip(doc, false);
      var needsYou = doc.getElementById('ms-needs-you-pill');
      var notif = topbar.querySelector('.workspace-notification');
      if (needsYou && needsYou.parentNode === topbar) {
        topbar.insertBefore(chip, needsYou);
      } else if (notif && notif.parentNode === topbar) {
        topbar.insertBefore(chip, notif);
      } else {
        topbar.appendChild(chip);
      }
      mounted = true;
    }

    var mobileHeader = typeof doc.querySelector === 'function' ? doc.querySelector('.mobile-header') : null;
    if (mobileHeader && !mobileHeader.querySelector('.topbar-perf-chip[data-perf-host]')) {
      var mChip = buildHostChip(doc, true);
      var mSearch = mobileHeader.querySelector('.mobile-header-action[data-action="mobile-search"]');
      var mNotif = mobileHeader.querySelector('.mobile-header-action[data-action="notifications"]');
      var mTools = mobileHeader.querySelector('#ms-mobile-tools');
      var ref = (mSearch && mSearch.parentNode === mobileHeader)
        ? mSearch
        : ((mNotif && mNotif.parentNode === mobileHeader)
          ? mNotif
          : ((mTools && mTools.parentNode === mobileHeader) ? mTools : null));
      if (ref) mobileHeader.insertBefore(mChip, ref);
      else mobileHeader.appendChild(mChip);
      mounted = true;
    }

    if (mounted) schedulePatch(doc);
  }

  function resolveServerTitle(sid) {
    var shell = global.AppShell;
    if (shell && typeof shell.server === 'function') {
      var srv = shell.server(sid);
      if (srv && srv.name) return String(srv.name);
    }
    return sid === 'local' ? '本机' : String(sid || '本机');
  }

  function findPaneContext(sid, paneId) {
    var shell = global.AppShell;
    if (!shell || typeof shell.workspace !== 'function') return null;
    var ws = shell.workspace(sid);
    var sessions = (ws && ws.sessions) || [];
    for (var i = 0; i < sessions.length; i += 1) {
      var s = sessions[i];
      var windows = (s && s.windows) || [];
      for (var j = 0; j < windows.length; j += 1) {
        var w = windows[j];
        var panes = (w && w.panes) || [];
        for (var k = 0; k < panes.length; k += 1) {
          var p = panes[k];
          if (p && p.id === paneId) {
            return {
              sessionId: s.id || '',
              sessionName: s.name || s.id || '',
              windowId: w.id || '',
              windowName: w.name || w.id || '',
              paneLabel: p.label ? String(p.label).trim() : '',
              paneTitle: p.title ? String(p.title).trim() : '',
              command: p.command || p.name || '',
            };
          }
        }
      }
    }
    return null;
  }

  function resolveWindowSessionId(sid, winId, winEntry) {
    if (winEntry && winEntry.sessionId) return winEntry.sessionId;
    var shell = global.AppShell;
    if (!shell || typeof shell.workspace !== 'function') return undefined;
    var ws = shell.workspace(sid);
    var sessions = (ws && ws.sessions) || [];
    for (var i = 0; i < sessions.length; i += 1) {
      var wins = (sessions[i] && sessions[i].windows) || [];
      for (var j = 0; j < wins.length; j += 1) {
        if (wins[j] && wins[j].id === winId) return sessions[i].id;
      }
    }
    return undefined;
  }

  function navigateToRoute(route) {
    if (global.Router && typeof global.Router.go === 'function') {
      global.Router.go(route);
    }
  }

  function positionPopover(pop, anchorEl) {
    var doc = (anchorEl && anchorEl.ownerDocument) || global.document;
    var win = (doc && doc.defaultView) || global;
    var vw = Number(win.innerWidth) || 1024;
    var vh = Number(win.innerHeight) || 768;
    var margin = 8;

    pop.style.position = 'fixed';
    var rect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
      ? anchorEl.getBoundingClientRect()
      : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    var pRect = typeof pop.getBoundingClientRect === 'function'
      ? pop.getBoundingClientRect()
      : { width: 340, height: 320 };
    var popW = pRect.width > 0 ? pRect.width : Math.min(340, Math.max(200, vw - margin * 2));
    var popH = pRect.height > 0 ? pRect.height : Math.min(320, Math.max(160, vh - margin * 2));
    var hasAnchorBox = rect.width > 0 || rect.height > 0 || rect.left > 0 || rect.top > 0;

    var top = hasAnchorBox ? (rect.bottom + 6) : margin;
    if (hasAnchorBox && top + popH > vh - margin && (rect.top - popH - 6) >= margin) {
      top = rect.top - popH - 6;
    }
    var preferredLeft = (hasAnchorBox && rect.right > vw / 2) ? (rect.right - popW) : rect.left;
    var left = Math.max(margin, Math.min(preferredLeft, Math.max(margin, vw - popW - margin)));
    top = Math.max(margin, Math.min(top, Math.max(margin, vh - popH - margin)));

    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function onPopoverKeydown(event) {
    if (!_popoverState) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePopover({ restoreFocus: true });
    }
  }

  function onPopoverOutsideMousedown(event) {
    if (!_popoverState) return;
    var target = event && event.target;
    if (target && (_popoverState.el.contains(target) || (_popoverState.anchorEl && _popoverState.anchorEl.contains(target)))) {
      return;
    }
    closePopover();
  }

  function onPopoverHashchange() {
    if (!_popoverState) return;
    closePopover();
  }

  function onPopoverResize() {
    if (!_popoverState) return;
    repositionOpenPopover(_popoverState);
  }

  /** Close any active host or pane performance popover cleanly. */
  function closePopover(opts) {
    if (!_popoverState) return;
    var prev = _popoverState;
    _popoverState = null;
    _popoverToken += 1;

    var doc = prev.doc || (prev.el && prev.el.ownerDocument) || global.document;
    var win = prev.win || (doc && doc.defaultView) || global;
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('mousedown', onPopoverOutsideMousedown, true);
      doc.removeEventListener('keydown', onPopoverKeydown, true);
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('hashchange', onPopoverHashchange);
      win.removeEventListener('resize', onPopoverResize);
    }
    if (prev.anchorEl && typeof prev.anchorEl.setAttribute === 'function') {
      prev.anchorEl.setAttribute('aria-expanded', 'false');
    }
    if (prev.el && prev.el.parentNode) {
      prev.el.parentNode.removeChild(prev.el);
    }
    if (opts && opts.restoreFocus && prev.anchorEl && prev.anchorEl.isConnected && typeof prev.anchorEl.focus === 'function') {
      try {
        prev.anchorEl.focus({ preventScroll: true });
      } catch (_e) {
        prev.anchorEl.focus();
      }
    }
  }

  function buildPopoverHeader(doc, titleText, metaText, summaryNode) {
    var head = doc.createElement('div');
    head.className = 'perf-pop-head';

    var info = doc.createElement('div');
    info.className = 'perf-pop-head-main';
    var title = doc.createElement('span');
    title.className = 'perf-pop-title';
    title.textContent = titleText;
    info.appendChild(title);
    if (metaText) {
      var meta = doc.createElement('span');
      meta.className = 'perf-pop-meta';
      meta.textContent = metaText;
      info.appendChild(meta);
    }
    head.appendChild(info);

    if (summaryNode) head.appendChild(summaryNode);

    var closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'blk-btn-small perf-pop-close';
    closeBtn.setAttribute('data-perf-close', '1');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      closePopover({ restoreFocus: true });
    });
    head.appendChild(closeBtn);
    return head;
  }

  function buildPopoverFooter(doc, serverId, opts) {
    var showDisable = Boolean(opts && opts.showDisable);
    var foot = doc.createElement('div');
    foot.className = showDisable ? 'perf-pop-foot has-off' : 'perf-pop-foot';
    if (showDisable) {
      var offBtn = doc.createElement('button');
      offBtn.type = 'button';
      offBtn.className = 'perf-pop-off-btn';
      offBtn.setAttribute('data-perf-mode', 'off');
      offBtn.textContent = '关闭显示';
      offBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setMode('off');
      });
      foot.appendChild(offBtn);
    }
    var linkBtn = doc.createElement('button');
    linkBtn.type = 'button';
    linkBtn.className = 'blk-menu-item perf-pop-link';
    linkBtn.setAttribute('data-perf-panel-link', '1');
    linkBtn.textContent = '打开完整性能面板 →';
    linkBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      closePopover();
      navigateToRoute({ name: 'server', params: { serverId: serverId, section: 'performance' } });
    });
    foot.appendChild(linkBtn);
    return foot;
  }

  function replaceElementChildren(el, children) {
    if (typeof el.replaceChildren === 'function') {
      el.replaceChildren.apply(el, children);
    } else {
      el.textContent = '';
      for (var i = 0; i < children.length; i += 1) {
        el.appendChild(children[i]);
      }
    }
  }

  function computeWindowPressure(win, cpuCount, memTotalMB) {
    var cpuShare = clampNonNeg(win.cpu) / (Math.max(1, cpuCount) * 100);
    var memShare = memTotalMB > 0 ? clampNonNeg(win.memMB) / memTotalMB : 0;
    return cpuShare + memShare;
  }

  function buildHostKpiCard(doc, label, value, tone, subText) {
    var card = doc.createElement('div');
    card.className = 'perf-pop-kpi';
    var lbl = doc.createElement('span');
    lbl.className = 'perf-pop-kpi-lbl';
    lbl.textContent = label;
    var val = doc.createElement('strong');
    val.className = 'perf-pop-kpi-val' + (tone && tone !== 'cool' ? ' is-' + tone : '');
    val.textContent = value;
    var sub = doc.createElement('small');
    sub.className = 'perf-pop-kpi-sub';
    sub.textContent = subText;
    card.appendChild(lbl);
    card.appendChild(val);
    card.appendChild(sub);
    return card;
  }

  function renderHostPopoverContent(state) {
    var pop = state.el;
    var doc = pop.ownerDocument || global.document;
    var prevList = pop.querySelector('.perf-pop-list');
    var prevScrollTop = prevList ? prevList.scrollTop : 0;

    var sid = state.serverId;
    var isOff = _mode === 'off';
    var snap = getSnapshot(sid);
    var host = (!isOff && snap && snap.available && snap.host) ? snap.host : null;
    var cpuCount = (host && Number(host.cpuCount) > 0) ? Number(host.cpuCount) : 1;
    var memTotalMB = (host && clampNonNeg(host.memTotalMB)) || 0;
    var hostTitle = resolveServerTitle(sid);
    var metaText = isOff
      ? '已关闭终端显示'
      : (host ? ('负载 ' + clampNonNeg(host.load1).toFixed(2) + ' / ' + cpuCount + '核') : '暂不可用');

    var children = [];
    children.push(buildPopoverHeader(doc, hostTitle, metaText, null));

    if (host) {
      var hostTones = toneFor('host', host);
      var kpis = doc.createElement('div');
      kpis.className = 'perf-pop-kpis';
      kpis.appendChild(
        buildHostKpiCard(doc, 'CPU', formatCpu(host.cpu), hostTones.cpuTone, '负载 ' + clampNonNeg(host.load1).toFixed(2)),
      );
      kpis.appendChild(
        buildHostKpiCard(
          doc,
          '内存',
          formatMem(host.memUsedMB) + ' / ' + formatMem(memTotalMB),
          hostTones.memTone,
          Math.round(clampNonNeg(host.memPct)) + '%',
        ),
      );
      children.push(kpis);

      var split = doc.createElement('div');
      split.className = 'perf-pop-split';
      var tmuxSpan = doc.createElement('span');
      tmuxSpan.textContent = 'tmux: ' + formatCpu(host.tmuxCpu) + ' · ' + formatMem(host.tmuxMemMB);
      var extSpan = doc.createElement('span');
      extSpan.textContent = '外部: ' + formatCpu(host.extCpu) + ' · ' + formatMem(host.extMemMB);
      split.appendChild(tmuxSpan);
      split.appendChild(extSpan);
      children.push(split);
    } else {
      var unavail = doc.createElement('div');
      unavail.className = 'blk-menu-empty';
      unavail.textContent = isOff
        ? '已关闭终端实时性能显示，后台遥测已暂停。选择下方模式即可重新开启。'
        : '暂无实时主机性能数据';
      children.push(unavail);
    }

    var modes = doc.createElement('div');
    modes.className = 'perf-pop-modes';
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', '显示模式');
    for (var m = 0; m < MODE_OPTIONS.length; m += 1) {
      (function (opt) {
        var btn = doc.createElement('button');
        btn.type = 'button';
        var active = _mode === opt.id;
        btn.className = 'perf-pop-mode-btn' + (active ? ' is-active' : '');
        btn.setAttribute('data-perf-mode', opt.id);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.textContent = opt.label;
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          setMode(opt.id);
        });
        modes.appendChild(btn);
      })(MODE_OPTIONS[m]);
    }
    children.push(modes);

    if (host) {
      var winHead = doc.createElement('div');
      winHead.className = 'blk-menu-section perf-pop-win-head';
      var winHeadLbl = doc.createElement('span');
      winHeadLbl.textContent = '窗口排行';
      var winHeadCols = doc.createElement('span');
      winHeadCols.className = 'perf-pop-col-labels';
      winHeadCols.textContent = 'CPU / 内存';
      winHead.appendChild(winHeadLbl);
      winHead.appendChild(winHeadCols);
      children.push(winHead);

      var list = doc.createElement('div');
      list.className = 'blk-menu-list perf-pop-list';

      var winEntries = Object.keys(snap.windows || {}).map(function (winId) {
        var entry = snap.windows[winId];
        return {
          winId: winId,
          entry: entry,
          pressure: computeWindowPressure(entry, cpuCount, memTotalMB),
        };
      });
      winEntries.sort(function (a, b) {
        if (b.pressure !== a.pressure) return b.pressure - a.pressure;
        if (b.entry.cpu !== a.entry.cpu) return b.entry.cpu - a.entry.cpu;
        if (b.entry.memMB !== a.entry.memMB) return b.entry.memMB - a.entry.memMB;
        return String(a.winId).localeCompare(String(b.winId));
      });

      if (winEntries.length === 0) {
        var emptyWin = doc.createElement('div');
        emptyWin.className = 'blk-menu-empty';
        emptyWin.textContent = '暂无 tmux 窗口';
        list.appendChild(emptyWin);
      } else {
        for (var i = 0; i < winEntries.length; i += 1) {
          (function (item) {
            var w = item.entry;
            var wTones = toneFor('window', { cpu: w.cpu, memMB: w.memMB, memTotalMB: memTotalMB });
            var sessionId = resolveWindowSessionId(sid, item.winId, w);
            var row = doc.createElement('button');
            row.type = 'button';
            row.className = 'blk-menu-item perf-pop-win-row';
            row.setAttribute('data-window-id', item.winId);
            if (sessionId) row.setAttribute('data-session-id', sessionId);

            var main = doc.createElement('span');
            main.className = 'perf-pop-win-main';
            var nameEl = doc.createElement('span');
            nameEl.className = 'perf-pop-win-name';
            nameEl.textContent = w.windowName || item.winId;
            var sessEl = doc.createElement('span');
            sessEl.className = 'perf-pop-win-sess';
            sessEl.textContent = w.sessionName || sessionId || '';
            main.appendChild(nameEl);
            main.appendChild(sessEl);

            var metrics = doc.createElement('span');
            metrics.className = 'perf-pop-win-metrics';
            var cpuEl = doc.createElement('span');
            cpuEl.className = 'perf-pop-metric is-cpu' + (wTones.cpuTone !== 'cool' ? ' is-' + wTones.cpuTone : '');
            cpuEl.textContent = formatCpu(w.cpu);
            var memEl = doc.createElement('span');
            memEl.className = 'perf-pop-metric is-mem' + (wTones.memTone !== 'cool' ? ' is-' + wTones.memTone : '');
            memEl.textContent = formatMem(w.memMB);
            metrics.appendChild(cpuEl);
            metrics.appendChild(memEl);

            row.appendChild(main);
            row.appendChild(metrics);
            row.addEventListener('click', function (e) {
              e.stopPropagation();
              closePopover();
              navigateToRoute({
                name: 'terminal',
                params: {
                  serverId: sid,
                  sessionId: sessionId,
                  windowId: item.winId,
                },
              });
            });
            list.appendChild(row);
          })(winEntries[i]);
        }
      }
      children.push(list);
    }

    children.push(buildPopoverFooter(doc, sid, { showDisable: !isOff }));
    replaceElementChildren(pop, children);

    var nextList = pop.querySelector('.perf-pop-list');
    if (nextList) nextList.scrollTop = prevScrollTop;
  }

  function normalizeProcRow(proc) {
    var p = proc || {};
    var rawCpu = finiteOrNull(p.cpu);
    var cpu = rawCpu !== null ? clampNonNeg(rawCpu) : clampNonNeg(p.cpuPercent);
    var rawMemMB = finiteOrNull(p.memMB);
    var memMB = rawMemMB !== null
      ? clampNonNeg(rawMemMB)
      : (finiteOrNull(p.memBytes) !== null ? clampNonNeg(p.memBytes) / (1024 * 1024) : 0);
    var tierKey = String(p.tier || 'ppid').toLowerCase();
    return {
      pid: p.pid,
      comm: p.comm || p.cmd || 'unknown',
      cmd: p.cmd || p.cmdline || p.comm || '',
      cpu: cpu,
      memMB: memMB,
      tierKey: tierKey,
      tierLabel: TIER_LABELS[tierKey] || tierKey.toUpperCase(),
    };
  }

  function renderPanePopoverContent(state) {
    var pop = state.el;
    var doc = pop.ownerDocument || global.document;
    var prevList = pop.querySelector('.perf-pop-list');
    var prevScrollTop = prevList ? prevList.scrollTop : 0;

    var sid = state.serverId;
    var pid = state.paneId;
    var paneStats = getPane(sid, pid);
    var dd = state.drilldown;
    var ddPane = (dd && dd.pane) || null;
    var ctx = findPaneContext(sid, pid);

    var titleText = (ctx && (ctx.paneLabel || ctx.paneTitle || ctx.command))
      || (ddPane && (ddPane.label || ddPane.command))
      || pid;
    var ctxParts = [];
    if ((ddPane && ddPane.windowName) || (ctx && ctx.windowName)) {
      ctxParts.push((ddPane && ddPane.windowName) || ctx.windowName);
    }
    if ((ddPane && ddPane.sessionName) || (ctx && ctx.sessionName)) {
      ctxParts.push((ddPane && ddPane.sessionName) || ctx.sessionName);
    }
    if (titleText !== pid) {
      ctxParts.push(pid);
    }
    var metaText = ctxParts.join(' · ');

    var cpuVal = paneStats
      ? clampNonNeg(paneStats.cpu)
      : (ddPane ? clampNonNeg(ddPane.cpuPercent) : null);
    var memVal = paneStats
      ? clampNonNeg(paneStats.memMB)
      : (ddPane ? clampNonNeg(ddPane.memMB) : null);

    var summaryNode = null;
    if (cpuVal !== null && memVal !== null) {
      var pTones = toneFor('pane', { cpu: cpuVal, memMB: memVal });
      summaryNode = doc.createElement('span');
      summaryNode.className = 'perf-pop-summary' + (pTones.overallTone !== 'cool' ? ' is-' + pTones.overallTone : '');
      summaryNode.textContent = formatCpu(cpuVal) + ' · ' + formatMem(memVal);
    }

    var children = [];
    children.push(buildPopoverHeader(doc, titleText, metaText, summaryNode));

    var procHead = doc.createElement('div');
    procHead.className = 'blk-menu-section perf-pop-win-head';
    var procHeadLbl = doc.createElement('span');
    procHeadLbl.textContent = '归属进程';
    var procHeadCols = doc.createElement('span');
    procHeadCols.className = 'perf-pop-col-labels';
    procHeadCols.textContent = 'CPU / 内存';
    procHead.appendChild(procHeadLbl);
    procHead.appendChild(procHeadCols);
    children.push(procHead);

    var list = doc.createElement('div');
    list.className = 'blk-menu-list perf-pop-list';

    var rawProcs = (dd && Array.isArray(dd.procs))
      ? dd.procs
      : ((paneStats && Array.isArray(paneStats.top)) ? paneStats.top : []);

    if (rawProcs.length > 0) {
      for (var i = 0; i < rawProcs.length; i += 1) {
        var proc = normalizeProcRow(rawProcs[i]);
        var row = doc.createElement('div');
        row.className = 'perf-pop-proc-row';

        var main = doc.createElement('div');
        main.className = 'perf-pop-proc-main';
        var topLine = doc.createElement('div');
        topLine.className = 'perf-pop-proc-top';

        var commEl = doc.createElement('span');
        commEl.className = 'perf-pop-proc-comm';
        commEl.textContent = proc.comm;
        var tierEl = doc.createElement('span');
        tierEl.className = 'perf-pop-tier is-' + proc.tierKey;
        tierEl.textContent = proc.tierLabel;
        var pidEl = doc.createElement('span');
        pidEl.className = 'perf-pop-proc-pid';
        pidEl.textContent = String(proc.pid != null ? proc.pid : '');

        topLine.appendChild(commEl);
        topLine.appendChild(tierEl);
        topLine.appendChild(pidEl);
        main.appendChild(topLine);

        if (proc.cmd && proc.cmd !== proc.comm) {
          var cmdEl = doc.createElement('div');
          cmdEl.className = 'perf-pop-proc-cmd';
          cmdEl.title = proc.cmd;
          cmdEl.textContent = proc.cmd;
          main.appendChild(cmdEl);
        }

        var metrics = doc.createElement('div');
        metrics.className = 'perf-pop-proc-metrics';
        var cpuEl = doc.createElement('span');
        cpuEl.className = 'perf-pop-metric is-cpu';
        cpuEl.textContent = formatCpu(proc.cpu);
        var memEl = doc.createElement('span');
        memEl.className = 'perf-pop-metric is-mem';
        memEl.textContent = formatMem(proc.memMB);
        metrics.appendChild(cpuEl);
        metrics.appendChild(memEl);

        row.appendChild(main);
        row.appendChild(metrics);
        list.appendChild(row);
      }
    } else if (!state.loading) {
      var empty = doc.createElement('div');
      empty.className = 'blk-menu-empty';
      empty.textContent = state.loadError ? '进程详情加载失败' : '暂无活跃进程';
      list.appendChild(empty);
    }

    if (state.loading) {
      var loadingEl = doc.createElement('div');
      loadingEl.className = 'perf-pop-loading';
      loadingEl.textContent = '正在加载完整进程列表…';
      list.appendChild(loadingEl);
    }

    children.push(list);
    children.push(buildPopoverFooter(doc, sid));
    replaceElementChildren(pop, children);

    var nextList = pop.querySelector('.perf-pop-list');
    if (nextList) nextList.scrollTop = prevScrollTop;
  }

  function fetchPaneDrilldown(state) {
    var api = global.Api;
    if (!api || typeof api.get !== 'function' || typeof api.nodeUrl !== 'function') return;

    var sid = state.serverId;
    var pid = state.paneId;
    var token = state.token;
    var reqKey = sid + '\u0000' + pid;
    var promise = _inflightDrilldown.get(reqKey);

    if (!promise) {
      var url = api.nodeUrl(sid, '/api/perf/drilldown?paneId=' + encodeURIComponent(pid));
      promise = Promise.resolve(api.get(url));
      var cleanup = function () {
        if (_inflightDrilldown.get(reqKey) === promise) {
          _inflightDrilldown.delete(reqKey);
        }
      };
      promise.then(cleanup, cleanup);
      _inflightDrilldown.set(reqKey, promise);
    }

    promise.then(function (resp) {
      if (!_popoverState || _popoverState.token !== token || _popoverState.kind !== 'pane') return;
      if (_popoverState.serverId !== sid || _popoverState.paneId !== pid) return;
      var payload = (resp && resp.data && typeof resp.data === 'object') ? resp.data : resp;
      state.loading = false;
      if (!resp || resp.success === false || !payload || !Array.isArray(payload.procs)) {
        state.loadError = true;
      } else {
        state.loadError = false;
        state.drilldown = payload;
      }
      renderPanePopoverContent(state);
      repositionOpenPopover(state);
    }, function () {
      if (!_popoverState || _popoverState.token !== token || _popoverState.kind !== 'pane') return;
      if (_popoverState.serverId !== sid || _popoverState.paneId !== pid) return;
      state.loading = false;
      state.loadError = true;
      renderPanePopoverContent(state);
      repositionOpenPopover(state);
    });
  }

  function repositionOpenPopover(state) {
    if (!state || !state.el || !state.el.isConnected) return;
    var anchor = (state.anchorEl && state.anchorEl.isConnected !== false) ? state.anchorEl : null;
    positionPopover(state.el, anchor);
  }

  function refreshOpenPopover() {
    if (!_popoverState) return;
    if (_popoverState.kind === 'host') renderHostPopoverContent(_popoverState);
    else if (_popoverState.kind === 'pane') renderPanePopoverContent(_popoverState);
    repositionOpenPopover(_popoverState);
  }

  /** Open the unified host telemetry popover anchored to `anchorEl`, toggling closed on repeat click. */
  function openHostPopover(anchorEl, serverId) {
    var sid = String(serverId || (anchorEl ? resolveNodeServer(anchorEl) : getActiveServerId()) || 'local');
    if (_popoverState && _popoverState.kind === 'host' && _popoverState.anchorEl === anchorEl && _popoverState.serverId === sid) {
      closePopover();
      return;
    }
    closePopover();
    if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.closePopover === 'function') {
      global.AgentQuotaTelemetry.closePopover();
    }
    if (global.AppShell) {
      if (typeof global.AppShell.hideServerPicker === 'function') global.AppShell.hideServerPicker();
      if (typeof global.AppShell.hideRailRadarPopover === 'function') global.AppShell.hideRailRadarPopover();
    }
    var doc = (anchorEl && anchorEl.ownerDocument) || global.document;
    if (!doc || !doc.body) return;
    var win = doc.defaultView || global;

    var token = ++_popoverToken;
    var pop = doc.createElement('div');
    pop.className = 'blk-menu perf-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '主机性能详情');
    pop.dataset.perfPopover = 'host';
    pop.dataset.serverId = sid;

    _popoverState = {
      kind: 'host',
      el: pop,
      anchorEl: anchorEl || null,
      doc: doc,
      win: win,
      serverId: sid,
      paneId: null,
      token: token,
      drilldown: null,
      loading: false,
      loadError: false,
    };

    renderHostPopoverContent(_popoverState);
    doc.body.appendChild(pop);
    if (anchorEl && typeof anchorEl.setAttribute === 'function') {
      anchorEl.setAttribute('aria-expanded', 'true');
    }
    positionPopover(pop, anchorEl);
    doc.addEventListener('mousedown', onPopoverOutsideMousedown, true);
    doc.addEventListener('keydown', onPopoverKeydown, true);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('hashchange', onPopoverHashchange);
      win.addEventListener('resize', onPopoverResize);
    }
  }

  /** Open the read-only pane process attribution popover with instant cached rows and lazy drilldown. */
  function openPanePopover(anchorEl, serverId, paneId) {
    var sid = String(serverId || (anchorEl ? resolveNodeServer(anchorEl) : getActiveServerId()) || 'local');
    var pid = String(paneId || (anchorEl && anchorEl.dataset && anchorEl.dataset.perfPane) || '');
    if (!pid) return;

    if (_popoverState && _popoverState.kind === 'pane' && _popoverState.anchorEl === anchorEl
      && _popoverState.serverId === sid && _popoverState.paneId === pid) {
      closePopover();
      return;
    }
    closePopover();
    if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.closePopover === 'function') {
      global.AgentQuotaTelemetry.closePopover();
    }
    if (global.AppShell) {
      if (typeof global.AppShell.hideServerPicker === 'function') global.AppShell.hideServerPicker();
      if (typeof global.AppShell.hideRailRadarPopover === 'function') global.AppShell.hideRailRadarPopover();
    }
    var doc = (anchorEl && anchorEl.ownerDocument) || global.document;
    if (!doc || !doc.body) return;
    var win = doc.defaultView || global;

    var token = ++_popoverToken;
    var pop = doc.createElement('div');
    pop.className = 'blk-menu perf-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '窗格进程详情');
    pop.dataset.perfPopover = 'pane';
    pop.dataset.serverId = sid;
    pop.dataset.paneId = pid;

    var hasApi = Boolean(global.Api && typeof global.Api.get === 'function' && typeof global.Api.nodeUrl === 'function');
    _popoverState = {
      kind: 'pane',
      el: pop,
      anchorEl: anchorEl || null,
      doc: doc,
      win: win,
      serverId: sid,
      paneId: pid,
      token: token,
      drilldown: null,
      loading: hasApi,
      loadError: false,
    };

    renderPanePopoverContent(_popoverState);
    doc.body.appendChild(pop);
    if (anchorEl && typeof anchorEl.setAttribute === 'function') {
      anchorEl.setAttribute('aria-expanded', 'true');
    }
    positionPopover(pop, anchorEl);
    doc.addEventListener('mousedown', onPopoverOutsideMousedown, true);
    doc.addEventListener('keydown', onPopoverKeydown, true);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('hashchange', onPopoverHashchange);
      win.addEventListener('resize', onPopoverResize);
    }

    if (hasApi) fetchPaneDrilldown(_popoverState);
  }

  function onDocumentClick(event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.perf-popover')) return;

    var paneChip = target.closest('[data-perf-pane][data-perf-clickable="1"]');
    if (paneChip) {
      event.preventDefault();
      event.stopPropagation();
      openPanePopover(paneChip, resolveNodeServer(paneChip), paneChip.dataset.perfPane);
      return;
    }

    var hostChip = target.closest('[data-perf-host]');
    if (hostChip) {
      event.preventDefault();
      event.stopPropagation();
      openHostPopover(hostChip, resolveNodeServer(hostChip));
    }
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
    global.document.addEventListener('click', onDocumentClick, true);
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', function () {
        mountHostChips(global.document);
      });
    } else {
      mountHostChips(global.document);
    }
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
    mountHostChips: mountHostChips,
    openHostPopover: openHostPopover,
    openPanePopover: openPanePopover,
    closePopover: closePopover,
    onPatch: function (fn) { return addListener(_patchListeners, fn); },
    onSnapshot: function (fn) { return addListener(_snapshotListeners, fn); },
    onModeChange: function (fn) { return addListener(_modeListeners, fn); },
    _reset: function () {
      closePopover();
      _inflightDrilldown.clear();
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
